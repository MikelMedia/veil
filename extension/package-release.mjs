import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(root, "dist");
const guideDir = resolve(root, "guide");
const stageRoot = resolve(root, "usb-package");
const bundleDir = resolve(stageRoot, "Veil-by-Mikel-Media");
const webDownloadsDir = resolve(root, "../web/public/downloads");
const outZip = resolve(webDownloadsDir, "Veil-by-Mikel-Media-Extension.zip");
const localZip = resolve(root, "Veil-by-Mikel-Media-Extension.zip");

if (!existsSync(distDir)) {
  throw new Error("Run `npm run build` first so extension/dist exists.");
}

rmSync(stageRoot, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });
mkdirSync(webDownloadsDir, { recursive: true });

cpSync(distDir, resolve(bundleDir, "Veil-Extension"), { recursive: true });
cpSync(resolve(guideDir, "1-INSTALACION-LEEME.html"), resolve(bundleDir, "1-INSTALACION-LEEME.html"));
cpSync(resolve(guideDir, "1-INSTRUCCIONES.txt"), resolve(bundleDir, "1-INSTRUCCIONES.txt"));

rmSync(outZip, { force: true });
rmSync(localZip, { force: true });
execSync(`cd "${stageRoot}" && zip -rq "${outZip}" Veil-by-Mikel-Media`);
cpSync(outZip, localZip);

console.log(`✓ Packaged clean ZIP -> ${outZip}`);
