import { copyFileSync, existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const staticDir = resolve(root, "..", "static");
const assetsDir = resolve(staticDir, "assets");

rmSync(assetsDir, { recursive: true, force: true });
await build({ root, configFile: resolve(root, "vite.config.ts") });

const builtIndex = resolve(staticDir, "index.html");
const servedIndex = resolve(root, "..", "index.html");
if (!existsSync(builtIndex)) {
  throw new Error("Vite did not produce static/index.html");
}
copyFileSync(builtIndex, servedIndex);
rmSync(builtIndex);
