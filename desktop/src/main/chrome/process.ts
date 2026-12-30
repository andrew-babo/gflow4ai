import { execFile } from "node:child_process";

/** Read one process's argv through macOS ps without a shell or broad process enumeration. */
export function readMacProcessCommandLine(pid: number): Promise<string> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 }, (error, stdout) => {
      resolve(error ? "" : String(stdout).trim());
    });
  });
}
