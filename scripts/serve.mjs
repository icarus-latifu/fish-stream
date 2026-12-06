// Zero-dependency static server for local use: node scripts/serve.mjs
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT) || 4173;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

function send(res, status, message) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(message);
}

const server = createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "Method not allowed");
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${HOST}`).pathname);
  } catch {
    send(res, 400, "Bad request");
    return;
  }
  if (pathname.includes("\0")) {
    send(res, 400, "Bad request");
    return;
  }
  // Never expose dotfiles or dot-directories such as .git
  if (pathname.split(/[\\/]/).some((segment) => segment.startsWith("."))) {
    send(res, 403, "Forbidden");
    return;
  }

  let filePath = resolve(join(ROOT, pathname));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) {
    send(res, 403, "Forbidden");
    return;
  }

  let stats;
  try {
    stats = statSync(filePath);
    if (stats.isDirectory()) {
      filePath = join(filePath, "index.html");
      stats = statSync(filePath);
    }
  } catch {
    send(res, 404, "Not found");
    return;
  }

  res.writeHead(200, {
    "Content-Type": MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream",
    "Content-Length": stats.size,
    "Cache-Control": "no-cache"
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`Fish Stream running at http://${HOST}:${PORT}/ (Ctrl+C to stop)`);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Try: PORT=4174 npm run serve`);
  } else {
    console.error(`Server error: ${err.message}`);
  }
  process.exit(1);
});
