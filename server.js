const http = require("http");
const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");

const PORT = 5173;
const ROOT = __dirname;
const ALBUM = path.join(ROOT, ".memory-photos");
const PHOTO_ID = /^[a-f0-9]{64}$/;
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
  return { id, name: photo.name, url: photo.type ? `./api/photos/${id}` : photo.src };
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
  const data = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(src);
  const type = data?.[1].toLowerCase();
  if (data ? !PHOTO_TYPES.has(type) : !src || /^(?:[^/?#]+:)/.test(src) && !/^https?:\/\//i.test(src)) {
    return sendJson(res, 400, { error: "照片格式或链接不受支持" });
  }

  const bytes = data ? Buffer.from(data[2], "base64") : null;
  const id = createHash("sha256").update(type || "url").update("\0").update(bytes || src).digest("hex");
  const existing = await readPhotoMeta(id);
  if (existing) return sendJson(res, 200, albumItem(id, existing));

  await fs.promises.mkdir(ALBUM, { recursive: true, mode: 0o700 });
  const pending = await fs.promises.mkdtemp(path.join(ALBUM, ".incoming-"));
  const photo = { name, createdAt: Date.now(), ...(bytes ? { type } : { src }) };
  try {
    if (bytes) await fs.promises.writeFile(path.join(pending, "image"), bytes, { mode: 0o600 });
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
      const image = await fs.promises.readFile(path.join(ALBUM, id, "image")).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!image) return sendJson(res, 404, { error: "照片不存在" });
      res.writeHead(200, {
        "Content-Type": photo.type, "Content-Length": image.length, "Cache-Control": "no-store",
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

  // 静态文件：限制在根目录内，防止路径穿越
  const fp = path.resolve(ROOT, "." + urlPath);
  if ((fp !== ROOT && !fp.startsWith(ROOT + path.sep)) || fp === ALBUM || fp.startsWith(ALBUM + path.sep)) {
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

server.listen(PORT, () => {
  console.log(`✅ Server running at http://127.0.0.1:${PORT}`);
  const n = scanRootPhotos().length;
  console.log(`🖼️  根目录检测到 ${n} 张图片，将自动挂到树上`);
});
