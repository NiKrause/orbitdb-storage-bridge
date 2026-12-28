// Bundle size after tree shaking: one production build per entry in src/bundle/.
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { build } from "vite";

const root = import.meta.dirname;

/** The npm package a module belongs to. */
const packageOf = (id) =>
  id.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1] ?? "(spike)";

async function measure(file) {
  const [result] = [
    await build({
      root,
      configFile: false,
      logLevel: "error",
      build: {
        write: false,
        target: "es2022",
        rollupOptions: { input: `${root}/src/bundle/${file}` },
      },
    }),
  ].flat();
  const chunks = result.output.filter((item) => item.type === "chunk");
  const entry = chunks.find((chunk) => chunk.isEntry);
  // What loads with the entry; the rest is behind a dynamic import().
  const eager = new Set();
  const visit = (name) => {
    if (eager.has(name)) return;
    eager.add(name);
    chunks.find((chunk) => chunk.fileName === name)?.imports.forEach(visit);
  };
  visit(entry.fileName);
  const size = (list) => {
    const parts = list.map((chunk) => Buffer.from(chunk.code));
    const sum = (fn) =>
      parts.reduce((total, part) => total + fn(part).length, 0);
    return {
      raw: sum((p) => p),
      gzip: sum((p) => gzipSync(p, { level: 9 })),
      brotli: sum((p) => brotliCompressSync(p)),
    };
  };
  const packages = {};
  for (const chunk of chunks.filter((c) => eager.has(c.fileName))) {
    for (const [id, module] of Object.entries(chunk.modules)) {
      const name = packageOf(id);
      packages[name] = (packages[name] ?? 0) + module.renderedLength;
    }
  }
  return {
    entry: basename(file, ".js"),
    eager: size(chunks.filter((c) => eager.has(c.fileName))),
    lazy: size(chunks.filter((c) => !eager.has(c.fileName))),
    largestPackages: Object.fromEntries(
      Object.entries(packages)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12),
    ),
    wasmFiles: result.output
      .filter((item) => item.fileName.endsWith(".wasm"))
      .map((item) => item.fileName),
  };
}

const files = (await readdir(`${root}/src/bundle`)).filter((name) =>
  name.endsWith(".js"),
);
const results = await Promise.all(files.map(measure));
await mkdir(`${root}/out`, { recursive: true });
await writeFile(
  `${root}/out/bundle.json`,
  `${JSON.stringify(results, null, 2)}\n`,
);
for (const { entry, eager, lazy, largestPackages, wasmFiles } of results) {
  const kb = (n) => `${(n / 1000).toFixed(1)} kB`;
  console.log(
    `${entry}: ${kb(eager.raw)} raw, ${kb(eager.gzip)} gzip, ${kb(eager.brotli)} brotli; lazy ${kb(lazy.gzip)} gzip; .wasm files: ${wasmFiles.length}`,
  );
  console.log(
    `   ${Object.entries(largestPackages)
      .map(([name, n]) => `${name} ${kb(n)}`)
      .join(", ")}`,
  );
}
