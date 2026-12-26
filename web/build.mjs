// Builds the web app into dist/: esbuild bundles src/main.ts to dist/app.js (and the imported
// CSS to dist/app.css), index.html is copied, then the gzipped bundle size is printed and the
// build fails above 150 KB (PRD §7) or when a file from outside src/ is in the bundle. dist/ is
// wiped first except .gitkeep, which keeps the folder in git so go:embed works on a fresh clone.
import { build } from "esbuild";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { gzipSync } from "node:zlib";

const root = fileURLToPath(new URL(".", import.meta.url));
const dist = path.join(root, "dist");
const SIZE_LIMIT = 150 * 1024;

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await writeFile(path.join(dist, ".gitkeep"), "");

const { metafile } = await build({
  absWorkingDir: root,
  metafile: true,
  entryPoints: [path.join(root, "src/main.ts")],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  sourcemap: false,
  outfile: path.join(dist, "app.js"),
  logLevel: "silent",
});

// THIRD-PARTY-NOTICES says that the web app has no third-party code.
const foreign = Object.keys(metafile.inputs).filter((file) => !file.startsWith("src/"));
if (foreign.length > 0) {
  console.error(`build: only files of src/ may be in the web app, but these are too: ${foreign.join(", ")}`);
  process.exit(1);
}

await copyFile(path.join(root, "index.html"), path.join(dist, "index.html"));
await copyFile(path.join(root, "favicon.svg"), path.join(dist, "favicon.svg"));

let gzipped = 0;
for (const name of ["app.js", "app.css"]) {
  try {
    const raw = await readFile(path.join(dist, name));
    gzipped += gzipSync(raw).length;
  } catch {
    // app.css is absent until main.ts imports a stylesheet; that is fine.
  }
}
console.log(`build: app.js + app.css = ${gzipped} bytes gzipped (limit ${SIZE_LIMIT})`);
if (gzipped > SIZE_LIMIT) {
  console.error("build: gzipped bundle exceeds the 150 KB limit");
  process.exit(1);
}
