// Builds the page once and serves it under several policies.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { build } from "vite";

const root = import.meta.dirname;
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".car": "application/vnd.ipld.car",
};

/** Le-Space/pad's production policy, svelte.config.js, read on 2026-12-28. */
export const PAD = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' https: wss:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");
const WASM = PAD.replace(
  "script-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
);

/** `meta` is in the page only, as pad has it; `header` is on every response, workers included. */
export const POLICIES = {
  pad: { meta: PAD },
  "pad-header": { header: PAD },
  wasm: { meta: WASM },
  frames: { meta: PAD.replace("frame-src 'none'", "frame-src http:") },
  none: {},
};

export const buildPage = () =>
  build({
    root,
    configFile: false,
    logLevel: "error",
    build: { outDir: "dist", target: "es2022", modulePreload: false },
    worker: { format: "es" },
  });

/** One origin per policy, plus one that only serves a frame. */
export async function serve() {
  const listen = async (handler) => {
    const server = createServer((request, response) =>
      handler(request, response).catch(() => response.writeHead(404).end()),
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => server.close(),
    };
  };
  const origins = {};
  for (const [name, { meta, header }] of Object.entries(POLICIES)) {
    origins[name] = await listen(async (request, response) => {
      const path = new URL(request.url, "http://x").pathname;
      if (path.includes("..")) throw new Error("no");
      const file = join(
        root,
        path.startsWith("/out/") ? "" : "dist",
        path === "/" ? "index.html" : path,
      );
      let body = await readFile(file);
      if (path === "/")
        body = body
          .toString()
          .replace(
            "<!--csp-->",
            meta
              ? `<meta http-equiv="Content-Security-Policy" content="${meta}">`
              : "",
          );
      response.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        ...(header ? { "content-security-policy": header } : {}),
      });
      response.end(body);
    });
  }
  const frame = await listen(async (_, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<script>parent.postMessage('frame-alive', '*')</script>");
  });
  return {
    origins,
    frame,
    close: () =>
      [...Object.values(origins), frame].forEach((server) => server.close()),
  };
}
