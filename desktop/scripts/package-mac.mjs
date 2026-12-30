// Package the fresh out/ bundle as an ad-hoc signed local macOS app and compressed disk image.
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeThirdPartyNotices } from "./third-party-notices.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const electronVersion = pkg.devDependencies.electron.replace(/^[^\d]*/, "");
const release = path.join(root, "release");
const scriptArgs = process.argv.slice(2);
if (scriptArgs.length !== 0 && (scriptArgs.length !== 2 || scriptArgs[0] !== "--arch")) throw new Error("Usage: package-mac.mjs [--arch x64|arm64]");
const requestedArch = scriptArgs[1];
const arches = requestedArch ? [requestedArch] : ["x64", "arm64"];

if (process.platform !== "darwin") throw new Error("Mac packages must be built on macOS");
if (scriptArgs.length && !requestedArch) throw new Error("--arch requires x64 or arm64");
if (arches.some((arch) => !["x64", "arm64"].includes(arch))) throw new Error(`Unsupported macOS architecture: ${arches.join(", ")}`);
if (!fs.existsSync(path.join(root, "out", "main.cjs"))) throw new Error("desktop/out is missing. Run bun run build first.");
fs.mkdirSync(release, { recursive: true });

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-studio-icon-"));
try {
  const icon = createMacIcon(path.join(root, "..", "src", "studio", "ui", "gflow-logo.png"));
  const notices = path.join(tempDir, "THIRD_PARTY_NOTICES.txt");
  writeThirdPartyNotices(root, notices);
  for (const arch of arches) {
    const [packagedDir] = await packager({
      dir: path.join(root, "out"),
      name: "Flow Studio",
      executableName: "FlowStudio",
      platform: "darwin",
      arch,
      electronVersion,
      appVersion: pkg.version,
      appBundleId: "com.andrewbabo.gflow4ai",
      out: release,
      overwrite: true,
      asar: true,
      prune: false,
      icon,
      appCopyright: "Flow Studio contributors",
      extraResource: [notices],
      // Local ad-hoc builds have no Team ID for hardened runtime library validation.
      osxSign: {
        identity: "-",
        identityValidation: false,
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        optionsForFile: () => ({ hardenedRuntime: false }),
      },
    });

    const appPath = path.join(packagedDir, "Flow Studio.app");
    if (!fs.existsSync(appPath)) throw new Error(`Packager did not create the app bundle at ${appPath}`);
    if (!fs.existsSync(path.join(appPath, "Contents", "Resources", "THIRD_PARTY_NOTICES.txt"))) throw new Error("Third-party notices were not included before code signing");
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "inherit" });
    // Static verification alone cannot prove that dyld will load the Electron framework.
    if (arch === process.arch) {
      execFileSync(path.join(appPath, "Contents", "MacOS", "FlowStudio"), ["-e", "process.exit(process.versions.electron ? 0 : 1)"], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        timeout: 30_000,
        stdio: "inherit",
      });
    }

    const dmgPath = path.join(release, `FlowStudio-${pkg.version}-mac-${arch}.dmg`);
    execFileSync("hdiutil", ["create", "-volname", "Flow Studio", "-srcfolder", packagedDir, "-ov", "-format", "UDZO", dmgPath], { stdio: "inherit" });
    console.log(`packaged ${appPath}\ndmg ${dmgPath} (${(fs.statSync(dmgPath).size / 1048576).toFixed(1)} MB)`);
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

function createMacIcon(source) {
  const png = path.join(tempDir, "source.png");
  const iconset = path.join(tempDir, "FlowStudio.iconset");
  const icns = path.join(tempDir, "FlowStudio.icns");
  fs.mkdirSync(iconset);
  execFileSync("sips", ["-s", "format", "png", source, "--out", png], { stdio: "ignore" });
  for (const [size, name] of [
    [16, "icon_16x16.png"], [32, "icon_16x16@2x.png"],
    [32, "icon_32x32.png"], [64, "icon_32x32@2x.png"],
    [128, "icon_128x128.png"], [256, "icon_128x128@2x.png"],
    [256, "icon_256x256.png"], [512, "icon_256x256@2x.png"],
    [512, "icon_512x512.png"], [1024, "icon_512x512@2x.png"],
  ]) {
    execFileSync("sips", ["-z", String(size), String(size), png, "--out", path.join(iconset, name)], { stdio: "ignore" });
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", icns], { stdio: "ignore" });
  return icns;
}
