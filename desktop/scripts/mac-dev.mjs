// Build the desktop app and open the fresh output in Electron, forwarding Electron command-line options.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("mac:dev must run on macOS");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const electron = createRequire(import.meta.url)("electron");
const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));

const build = spawn(process.execPath, [path.join(root, "scripts", "build.mjs")], { stdio: "inherit", cwd: root });
const buildCode = await new Promise((resolve, reject) => {
  build.once("error", reject);
  build.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
});
if (buildCode !== 0) process.exitCode = Number(buildCode);
else {
  const app = spawn(electron, [path.join(root, "out"), ...args], { stdio: "inherit", cwd: root, env: process.env });
  const appCode = await new Promise((resolve, reject) => {
    app.once("error", reject);
    app.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  process.exitCode = Number(appCode);
}
