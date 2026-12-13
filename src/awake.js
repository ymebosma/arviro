// Keeping the computer awake while a long download runs. A laptop that goes to sleep halfway stops the
// download; the command that prevents it is the system's own, tied to this process, so that it ends when
// Arviro ends, however that happens. Where there is no such command, nothing is done.
import { spawn } from "node:child_process";

/**
 * Ask the system not to go to sleep from idleness while process `pid` runs.
 * macOS: `caffeinate -i -w <pid>`. Linux with systemd: `systemd-inhibit` around a command that waits for the pid.
 * Returns a function that lifts the request. A command that is missing or fails is not an obstacle.
 */
export function keepAwake({ platform = process.platform, pid = process.pid, spawnImpl = spawn } = {}) {
  const command = platform === "darwin"
    ? ["caffeinate", ["-i", "-w", String(pid)]]
    : platform === "linux"
      ? ["systemd-inhibit", ["--what=idle:sleep", "--who=arviro", "--why=library download", "tail", `--pid=${pid}`, "-f", "/dev/null"]]
      : null;
  if (!command) return () => {};
  let child;
  try {
    child = spawnImpl(command[0], command[1], { stdio: "ignore" });
  } catch {
    return () => {};
  }
  child.on?.("error", () => {});
  child.unref?.();
  return () => { try { child.kill(); } catch {} };
}
