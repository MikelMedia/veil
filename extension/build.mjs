import { build } from "vite";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = resolve(root, "dist");

if (existsSync(dist)) rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1. Build Side Panel (HTML + CSS + full document engine)
await build({
  root,
  base: "./",
  publicDir: resolve(root, "public"),
  build: {
    outDir: dist,
    emptyOutDir: false,
    rollupOptions: {
      input: {
        sidepanel: resolve(root, "sidepanel.html"),
      },
    },
  },
});

// 2. Build Background Service Worker (single ESM bundle)
await build({
  root,
  publicDir: false,
  build: {
    outDir: dist,
    emptyOutDir: false,
    lib: {
      entry: resolve(root, "src/background.ts"),
      formats: ["es"],
      fileName: () => "background.js",
    },
    rollupOptions: {
      output: { inlineDynamicImports: true },
    },
  },
});

// 3. Build Content Script (single self-contained IIFE bundle for Chrome MV3)
await build({
  root,
  publicDir: false,
  build: {
    outDir: dist,
    emptyOutDir: false,
    lib: {
      entry: resolve(root, "src/content.ts"),
      name: "VeilMikelMediaContent",
      formats: ["iife"],
      fileName: () => "content.js",
    },
    rollupOptions: {
      output: { inlineDynamicImports: true },
    },
  },
});

// 4. Copy bundled PDF.js worker into dist root for offline/CSP-safe PDF reading in Side Panel
const pdfWorkerSrc = resolve(root, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs");
if (existsSync(pdfWorkerSrc)) {
  cpSync(pdfWorkerSrc, resolve(dist, "pdf.worker.min.mjs"));
}

console.log("\n✓ Veil by Mikel Media Extension built cleanly into extension/dist/");
