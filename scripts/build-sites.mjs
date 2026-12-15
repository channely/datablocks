/**
 * Dual-entry static distribution. The Site homepage opens the training studio.
 * The classic canvas keeps its base path and passes rows locally via a channel.
 */
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "vite";

const out = resolve("dist/sites");
const base = "/datablocks/";
const canvas = resolve(out, "datablocks");
await build({
  base,
  mode: "sites",
  build: { outDir: canvas, emptyOutDir: true, license: { fileName: "THIRD-PARTY-NOTICES.md" } },
});

// Remove the empty execution iframe as well as disabling the runtime in this mode.
const index = resolve(canvas, "index.html");
const html = (await readFile(index, "utf8")).replace(
  /\s*<iframe id="use-execution-iframe"[^>]*><\/iframe>/u,
  "",
);
await writeFile(index, html);
await copyFile(resolve(canvas, "training.html"), resolve(out, "index.html"));
const api = resolve(canvas, "api/bailian");
await mkdir(api, { recursive: true });
await writeFile(resolve(api, "status"), JSON.stringify({ available: false }) + "\n");
