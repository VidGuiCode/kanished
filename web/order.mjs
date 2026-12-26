// Writes src/order.ts: the order of the modules in app.js that compresses best. gzip looks back 32 KB
// only, so modules with similar code have to stand near each other. The order does not change what the
// app does: a module still comes after everything it imports. Run it (npm run order) when many modules
// were added or moved; it tries out moves for some minutes.
import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gzipSync } from "node:zlib";

const SECONDS = Number(process.argv[2] ?? 300);
const root = fileURLToPath(new URL(".", import.meta.url));

// The bundle with a mark behind each module, so it can be cut into its modules.
const files = [];
const marked = {
  name: "mark",
  setup: (b) => b.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, async ({ path: file }) => {
    const n = files.push(path.relative(root, file).replaceAll("\\", "/")) - 1;
    return { contents: `${await readFile(file, "utf8")}\n;globalThis["@${n}"]=0;`, loader: "ts" };
  }),
};
const { outputFiles, metafile } = await build({
  absWorkingDir: root, entryPoints: ["src/main.ts"], outdir: "dist", bundle: true, minify: true, format: "esm",
  target: "es2022", write: false, metafile: true, plugins: [marked],
});
const parts = outputFiles.find((f) => f.path.endsWith(".js")).text.split(/globalThis\["@(\d+)"\]=0[;,]?/);
const modules = [];
for (let i = 0; i + 1 < parts.length; i += 2) {
  const file = files[Number(parts[i + 1])];
  if (file !== "src/order.ts") modules.push({ file, code: parts[i] });
}

// emit is the order in which esbuild writes the modules when src/order.ts names them in this order: what a module
// imports comes first, and of two that import each other the one that is reached last.
const place = new Map(modules.map((m, i) => [m.file, i]));
const imports = modules.map((m) => metafile.inputs[m.file].imports.map((x) => place.get(x.path)).filter((i) => i !== undefined));
const emit = (order) => {
  const seen = new Set();
  const out = [];
  const visit = (m) => {
    if (seen.has(m)) return;
    seen.add(m);
    imports[m].forEach(visit);
    out.push(m);
  };
  order.forEach(visit);
  visit(place.get("src/main.ts"));
  return out;
};
// Two modules that import each other stay as they are now: the later one can use the earlier one while it loads.
const pairs = imports.flatMap((list, i) => list.map((j) => [Math.min(i, j), Math.max(i, j)]));
const isAllowed = (order) => {
  const at = [];
  order.forEach((m, i) => (at[m] = i));
  return pairs.every(([a, b]) => at[a] < at[b]);
};
const size = (order) => gzipSync(order.map((m) => modules[m].code).join("")).length;
const random = (n) => Math.floor(Math.random() * n);

// Simulated annealing: a move that makes the bundle larger is taken too, less and less often.
// It starts with src/order.ts as it is, and the modules that are missing there; main.ts always comes last.
const listed = metafile.inputs["src/order.ts"].imports.map((x) => place.get(x.path));
let now = [...new Set([...listed, ...place.values()])].filter((m) => m !== place.get("src/main.ts"));
let bytes = size(emit(now));
let best = { order: now, bytes };
console.log(`order: ${bytes} bytes before`);
const start = Date.now();
for (let done = 0; done < 1; done = (Date.now() - start) / (SECONDS * 1000)) {
  const order = now.slice();
  const some = order.splice(random(order.length), 1 + random(8));
  order.splice(random(order.length + 1), 0, ...some);
  const emitted = emit(order);
  if (!isAllowed(emitted)) continue;
  const next = size(emitted);
  if (next > bytes && Math.random() > Math.exp((bytes - next) / (8 * (1 - done)))) continue;
  now = order;
  bytes = next;
  if (bytes < best.bytes) best = { order, bytes };
}
console.log(`order: ${best.bytes} bytes after`);

const lines = best.order.map((m) => `import "${modules[m].file.replace(/^src/, ".").replace(/\.ts$/, "")}";\n`);
await writeFile(path.join(root, "src/order.ts"), `// Written by order.mjs: the order of the modules in app.js, for a smaller download. Nothing here is code.
// A module that is missing here is not lost: it stands before the first one that imports it.
${lines.join("")}`);
