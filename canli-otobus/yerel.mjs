import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "./worker.mjs";

const ROOT = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const PORT = 8767;
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const PUBLIC_DIRS = new Set(["data", "icons", "resimler", "sayfalar", "vendor"]);
const PUBLIC_FILES = new Set(["index.html", "manifest.json", "style.css", "778-2026-2027-guz-ders-programi-lisans-2.pdf"]);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

function publicFile(path) {
  const parts = path.split("/");
  return parts.every(part => part && !part.startsWith("."))
    && (parts.length === 1 ? PUBLIC_FILES.has(parts[0]) : PUBLIC_DIRS.has(parts[0]));
}

function reply(response, status, content) {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(content);
}

const server = createServer(async (request, response) => {
  if (!HOSTS.has(request.headers.host)) return reply(response, 403, "Yerel adres gerekli.");
  const base = `http://${request.headers.host}`;
  try {
    const url = new URL(request.url, base);
    if (url.origin !== base) return reply(response, 400, "Geçersiz adres.");

    if (url.pathname === "/api/canli-otobus") {
      const result = await worker.fetch(new Request(`${base}/${url.search}`, {
        method: request.method,
        headers: request.headers.origin ? { Origin: request.headers.origin } : {},
      }));
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
      return;
    }

    if (!["GET", "HEAD"].includes(request.method)) return reply(response, 405, "Yalnızca GET ve HEAD desteklenir.");
    const path = decodeURIComponent(url.pathname).slice(1) || "index.html";
    if (!publicFile(path)) return reply(response, 404, "Dosya bulunamadı.");
    const file = await realpath(resolve(ROOT, path));
    if (!publicFile(relative(ROOT, file))) return reply(response, 404, "Dosya bulunamadı.");
    const type = TYPES[extname(file)];
    if (!type) return reply(response, 404, "Dosya bulunamadı.");
    const body = await readFile(file);
    response.writeHead(200, {
      "Content-Type": type,
      "Content-Length": body.length,
      "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") return reply(response, 404, "Dosya bulunamadı.");
    if (error instanceof URIError) return reply(response, 400, "Geçersiz adres.");
    console.error(error);
    reply(response, 500, "İstek şu anda tamamlanamadı.");
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Canlı durak paneli: http://127.0.0.1:${PORT}/sayfalar/otobus-saatleri.html#durak-seferleri`);
});
