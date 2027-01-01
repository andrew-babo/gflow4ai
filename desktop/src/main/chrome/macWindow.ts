import { execFile } from "node:child_process";

// macOS can clamp CDP window bounds to the display. Each managed profile has
// its own browser process, so target only that application instance by PID.
// AppKit needs no System Events scripting or accessibility permission.
// JXA invokes zero-argument Objective-C methods on property access. Check
// the resulting state since hide/unhide may return false on a no-op.
const operations = {
  activate: "return app.activateWithOptions(3)", // all windows, ignoring other apps
  hide: "app.hide; return waitForHidden(true)",
  show: "app.unhide; return waitForHidden(false)",
  hidden: "return app.isHidden",
} as const;

export function macWindow(pid: number, action: keyof typeof operations): Promise<boolean> {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(false);
  const script = `ObjC.import("AppKit");
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
    function waitForHidden(expected) {
      for (let i = 0; i < 20; ++i) {
        if (Boolean(app.isHidden) === expected) return true;
        $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
      }
      return false;
    }
    Boolean(app && !app.isTerminated && (function () { ${operations[action]} })())`;
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 5000 }, (err, out) => {
      resolve(!err && out.trim() === "true");
    });
  });
}
