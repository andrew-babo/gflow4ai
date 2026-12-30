// Packages out/ into a portable Windows x64 folder + ZIP under release/ (no installer; unzip and run FlowStudio.exe).
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeThirdPartyNotices } from "./third-party-notices.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const electronVersion = pkg.devDependencies.electron.replace(/^[^\d]*/, "");
const release = path.join(root, "release");
fs.mkdirSync(release, { recursive: true });

const [appDir] = await packager({
  dir: path.join(root, "out"),
  name: "FlowStudio",
  executableName: "FlowStudio",
  platform: "win32",
  arch: "x64",
  electronVersion,
  appVersion: pkg.version,
  out: release,
  overwrite: true,
  asar: true,
  prune: false,
  icon: path.join(root, "assets", "icon.ico"),
  win32metadata: { CompanyName: "Andrew Babo", FileDescription: "GFlow4AI for AI Agents", ProductName: "GFlow4AI", InternalName: "FlowStudio", OriginalFilename: "FlowStudio.exe" },
  appCopyright: "Flow Studio contributors",
});

// Third-party notices travel with the binary.
writeThirdPartyNotices(root, path.join(appDir, "THIRD_PARTY_NOTICES.txt"));

const zipName = `FlowStudio-${pkg.version}-win-x64.zip`;
const zipPath = path.join(release, zipName);
fs.rmSync(zipPath, { force: true });
execFileSync("zip", ["-qr9", zipPath, path.basename(appDir)], { cwd: release });
console.log(`packaged ${appDir}\nzip ${zipPath} (${(fs.statSync(zipPath).size / 1048576).toFixed(1)} MB)`);
