import fs from "node:fs";
import path from "node:path";

export function writeThirdPartyNotices(root, destination) {
  function readLicense(file) {
    try {
      return fs.readFileSync(path.join(root, file), "utf8");
    } catch (cause) {
      throw new Error(`Cannot package without ${file}. Run bun install and bun run build in desktop first.`, { cause });
    }
  }
  const parts = [
    "Flow Studio bundles the following third-party software:\n",
    "- Electron (MIT) — see LICENSE and LICENSES.chromium.html in this folder.",
    "- React, react-dom (MIT), lucide-react (ISC), proxy-chain (Apache-2.0), zod (MIT) — bundled into resources/app.asar.",
    "- Google Sans Flex font (SIL Open Font License 1.1):\n",
    readLicense("src/renderer/fonts/OFL.txt"),
    "- Manrope font (SIL Open Font License 1.1):\n",
    readLicense("src/renderer/fonts/manrope-OFL.txt"),
    "\n- Logo removal engine (\"Xoá logo Gemini\", resources/app.asar/logo-engine): @pilio/gemini-watermark-remover 1.0.48",
    "  by GargantuaX/Jad, a port of Gemini Watermark Tool by AllenK (Kwyshell), FDnCNN models from allenk/GeminiWatermarkTool (MIT):\n",
    readLicense("out/logo-engine/LICENSE"),
    "\n- mediabunny (MPL-2.0), bundled unmodified inside logo-engine/video-app.js. Source code: https://github.com/Vanilagy/mediabunny",
    "- mediabunny 1.66.8 (MPL-2.0), bundled unmodified in main.cjs for lossless MP4 packet remux; source: https://github.com/Vanilagy/mediabunny/tree/v1.66.8",
    readLicense("node_modules/mediabunny/LICENSE"),
    "  and the npm package @pilio/gemini-watermark-remover@1.0.48. License text: https://mozilla.org/MPL/2.0/",
    "\n- ONNX Runtime Web (MIT), logo-engine/onnxruntime:\n",
    readLicense("out/logo-engine/onnxruntime/LICENSE"),
    "  Its own third-party notices: resources/app.asar/logo-engine/onnxruntime/ThirdPartyNotices.txt",
  ];
  fs.writeFileSync(destination, parts.join("\n"));
}
