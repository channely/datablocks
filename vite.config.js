import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const index = fileURLToPath(new URL("./index.html", import.meta.url));
const training = fileURLToPath(new URL("./training.html", import.meta.url));

function trainingReleaseManifest() {
  let base;
  return {
    name: "training-release-manifest",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const assets = Object.keys(bundle)
          .filter((file) => file.startsWith("assets/"))
          .sort();
        this.emitFile({
          type: "asset",
          fileName: "training-release.json",
          source: `${JSON.stringify({ version: 1, base, assets }, null, 2)}\n`,
        });
      },
    },
  };
}

// Production builds are hosted under https://channely.github.io/datablocks/.
// Set VITE_BASE to deploy under a different repository or path.
export default defineConfig(({ command, isPreview, mode }) => ({
  base: process.env.VITE_BASE || (command === "build" || isPreview ? "/datablocks/" : "/"),
  plugins: [react(), tailwindcss(), ...(mode === "training" ? [trainingReleaseManifest()] : [])],
  publicDir: mode === "training" ? false : "public",
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  define: {
    // Some transitive browser dependencies still reference the Node global.
    global: "globalThis",
  },
  server: {
    port: 3000,
  },
  build: {
    rolldownOptions: {
      input: mode === "training" ? { training } : { index, training },
    },
    // No manualChunks: Rollup pulls every dependency of a manual chunk into it (React included),
    // which forced the Vega and Mapbox chunks into the entry's modulepreload list. The lazy
    // VegaChart/GeoView imports already split those stacks into their own async chunks.
    chunkSizeWarningLimit: 1600,
  },
}));
