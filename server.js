const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");

const PORT = 5173;
const HOST = process.env.HOST || "127.0.0.1";
const ROOT = __dirname;
const ALBUM = path.join(ROOT, ".memory-photos");
const PHOTO_ID = /^[a-f0-9]{64}$/;
const DATA_URL = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;
const PHOTO_LIMIT = 24 * 1024 * 1024;
const PHOTO_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/avif",
  "image/heic", "image/heif", "image/tiff", "image/x-icon", "image/svg+xml",
]);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".wasm": "application/wasm",
  ".task": "application/octet-stream",
  ".tgz": "application/gzip",
};
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

/** 扫描根目录里的图片，作为「自动上树」的照片列表 */
function scanRootPhotos() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(ROOT); } catch (e) { console.error("扫描目录失败", e); return out; }
  for (const name of names) {
    if (name === "preview.png") continue;
    const ext = path.extname(name).toLowerCase();
    if (!IMAGE_EXT.has(ext)) continue;
    const abs = path.join(ROOT, name);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      const base = name.replace(/\.[^.]+$/, "");
      // 哈希风格的长文件名不适合做相框标题，换成简短 label
      const title = /^[0-9a-f]{16,}$/i.test(base) ? "" : base;
      out.push({
        name: title,
        url: "/" + encodeURIComponent(name),   // 中文文件名安全编码
        mtime: st.mtimeMs,
      });
    } catch (e) { /* 跳过无法读取的文件 */ }
  }
  // 按修改时间排序，先放的图在前面，顺序稳定
  out.sort((a, b) => a.mtime - b.mtime);
  return out;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readPhotoMeta(id) {
  try {
    return JSON.parse(await fs.promises.readFile(path.join(ALBUM, id, "photo.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function albumItem(id, photo) {
  return {
    id, name: photo.name,
    url: photo.type ? `./api/photos/${id}` : photo.src,
    ...(photo.thumbType ? { thumbUrl: `./api/photos/${id}?thumb` } : {}),
  };
}

async function listAlbumPhotos() {
  const entries = await fs.promises.readdir(ALBUM).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const saved = await Promise.all(entries.filter(id => PHOTO_ID.test(id)).map(async id => {
    const photo = await readPhotoMeta(id);
    return photo && { ...albumItem(id, photo), createdAt: photo.createdAt };
  }));
  return saved.filter(Boolean).sort((a, b) => a.createdAt - b.createdAt);
}

/** 代抓外链图片：跟随跳转、限时、限体积，拿到字节与 MIME 交给相册存储 */
function fetchRemoteImage(src, redirects = 0) {
  return new Promise((resolve, reject) => {
    const url = new URL(src);
    const req = (url.protocol === "https:" ? https : http).get(url, {
      timeout: 15000,
      headers: { Accept: "image/*", "User-Agent": "A-Christmas-Wish/1.0" },
    }, res => {
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && location && redirects < 5) {
        res.resume();
        resolve(fetchRemoteImage(new URL(location, url).href, redirects + 1));
        return;
      }
      const type = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (res.statusCode !== 200 || !PHOTO_TYPES.has(type)) {
        res.resume();
        reject(new Error(res.statusCode !== 200 ? `远程图片返回 ${res.statusCode}` : "链接指向的不是图片"));
        return;
      }
      const chunks = [];
      let length = 0;
      res.on("data", chunk => {
        length += chunk.length;
        if (length > PHOTO_LIMIT) {
          req.destroy();
          reject(new Error("照片过大，请选一张较小的照片"));
        } else {
          chunks.push(chunk);
        }
      });
      res.on("end", () => resolve({ type, bytes: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("下载超时")));
    req.on("error", reject);
  });
}

async function saveAlbumPhoto(req, res) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= PHOTO_LIMIT) chunks.push(chunk);
  }
  if (length > PHOTO_LIMIT) return sendJson(res, 413, { error: "照片过大，请选一张较小的照片" });

  let input;
  try { input = JSON.parse(Buffer.concat(chunks)); } catch { return sendJson(res, 400, { error: "照片数据有误" }); }
  const src = typeof input?.src === "string" ? input.src.trim() : "";
  const name = typeof input?.name === "string" ? input.name.trim().slice(0, 255) : "";
  const data = DATA_URL.exec(src);
  const type = data?.[1].toLowerCase();
  if (data ? !PHOTO_TYPES.has(type) : !src || /^(?:[^/?#]+:)/.test(src) && !/^https?:\/\//i.test(src)) {
    return sendJson(res, 400, { error: "照片格式或链接不受支持" });
  }

  // data URL 直接解码；http(s) 外链由服务端代抓后存进本机相册（WebGL 贴图必须同源，
  // 第三方图床没有 CORS 头就挂不上树）；项目内的相对路径本来就同源，按原样记为链接
  let image = data ? { type, bytes: Buffer.from(data[2], "base64") } : null;
  if (!image && /^https?:\/\//i.test(src)) {
    try { image = await fetchRemoteImage(src); }
    catch (error) { return sendJson(res, 400, { error: `无法获取这张外链图片：${error.message}` }); }
  }

  // 可选缩略图：树和相册列表用它，查看器仍用原图
  const thumbData = image && DATA_URL.exec(typeof input?.thumb === "string" ? input.thumb.trim() : "");
  const thumbType = thumbData?.[1].toLowerCase();
  if (thumbData && !PHOTO_TYPES.has(thumbType)) return sendJson(res, 400, { error: "缩略图格式不受支持" });

  const id = createHash("sha256").update(image ? image.type : "url").update("\0").update(image ? image.bytes : src).digest("hex");
  const existing = await readPhotoMeta(id);
  if (existing) return sendJson(res, 200, albumItem(id, existing));

  await fs.promises.mkdir(ALBUM, { recursive: true, mode: 0o700 });
  const pending = await fs.promises.mkdtemp(path.join(ALBUM, ".incoming-"));
  const photo = { name, createdAt: Date.now(), ...(image ? { type: image.type } : { src }), ...(thumbData ? { thumbType } : {}) };
  try {
    if (image) await fs.promises.writeFile(path.join(pending, "image"), image.bytes, { mode: 0o600 });
    if (thumbData) await fs.promises.writeFile(path.join(pending, "thumb"), Buffer.from(thumbData[2], "base64"), { mode: 0o600 });
    await fs.promises.writeFile(path.join(pending, "photo.json"), JSON.stringify(photo), { mode: 0o600 });
    await fs.promises.rename(pending, path.join(ALBUM, id));
  } catch (error) {
    if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    const saved = await readPhotoMeta(id);
    if (!saved) throw error;
    return sendJson(res, 200, albumItem(id, saved));
  } finally {
    await fs.promises.rm(pending, { recursive: true, force: true });
  }
  return sendJson(res, 201, albumItem(id, photo));
}

async function handlePhotos(req, res, id) {
  const host = req.headers.host || "";
  const peer = req.socket.remoteAddress;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) ||
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer) ||
      (req.headers.origin && req.headers.origin !== `http://${host}`)) {
    return sendJson(res, 403, { error: "回忆相册仅供本机访问" });
  }
  if (id === null) {
    if (req.method === "GET") return sendJson(res, 200, { photos: [...await listAlbumPhotos(), ...scanRootPhotos()] });
    if (req.method === "POST") return saveAlbumPhoto(req, res);
  } else if (PHOTO_ID.test(id)) {
    if (req.method === "DELETE") {
      await fs.promises.rm(path.join(ALBUM, id), { recursive: true, force: true });
      return sendJson(res, 200, { deleted: true });
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const photo = await readPhotoMeta(id);
      if (!photo?.type) return sendJson(res, 404, { error: "照片不存在" });
      const thumb = new URL(req.url, "http://localhost").searchParams.has("thumb");
      if (thumb && !photo.thumbType) return sendJson(res, 404, { error: "照片不存在" });
      const image = await fs.promises.readFile(path.join(ALBUM, id, thumb ? "thumb" : "image")).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!image) return sendJson(res, 404, { error: "照片不存在" });
      res.writeHead(200, {
        "Content-Type": thumb ? photo.thumbType : photo.type, "Content-Length": image.length, "Cache-Control": "no-store",
        "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        "X-Content-Type-Options": "nosniff",
      });
      return res.end(req.method === "HEAD" ? undefined : image);
    }
  } else {
    return sendJson(res, 404, { error: "照片不存在" });
  }
  return sendJson(res, 405, { error: "不支持此操作" });
}

const server = http.createServer((req, res) => {
  // 统一解码 URL（支持中文文件名），去掉查询串
  let urlPath;
  try { urlPath = decodeURIComponent((req.url || "/").split("?")[0]); }
  catch (e) { urlPath = req.url || "/"; }
  if (urlPath === "/") urlPath = "/index.html";

  if (urlPath === "/api/photos" || urlPath.startsWith("/api/photos/")) {
    const id = urlPath === "/api/photos" ? null : urlPath.slice("/api/photos/".length);
    handlePhotos(req, res, id).catch(error => {
      console.error("相册操作失败", error);
      if (!res.writableEnded) sendJson(res, 500, { error: "相册操作失败，请重试" });
    });
    return;
  }

  // 静态文件：限制在根目录内，防止路径穿越；点开头的路径（.git、.memory-photos 等）一律拒绝
  const fp = path.resolve(ROOT, "." + urlPath);
  if (/(^|\/)\./.test(urlPath) || (fp !== ROOT && !fp.startsWith(ROOT + path.sep)) || fp === ALBUM || fp.startsWith(ALBUM + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("403 Forbidden");
    return;
  }
  const ext = path.extname(fp).toLowerCase();
  const ctype = MIME[ext] || "application/octet-stream";
  fs.readFile(fp, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": ctype });
    res.end(data);
  });
});

let port = PORT;
server.on("error", error => {
  if (error.code === "EADDRINUSE" && port < PORT + 10) {
    console.warn(`⚠️  端口 ${port} 已被占用，改用 ${port + 1}`);
    port += 1;
    server.listen(port, HOST);
    return;
  }
  console.error("❌ 服务启动失败：", error.message);
  process.exit(1);
});
server.on("listening", () => {
  console.log(`✅ Server running at http://${HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST}:${port}`);
  const n = scanRootPhotos().length;
  console.log(`🖼️  根目录检测到 ${n} 张图片，将自动挂到树上`);
});
server.listen(port, HOST);
