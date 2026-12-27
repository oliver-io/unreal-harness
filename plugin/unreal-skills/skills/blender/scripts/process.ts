import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
export function blenderExecutable() {
  const exe =
    process.env.BLENDER_BIN ||
    Bun.which("blender") ||
    Bun.which("blender-launcher.exe") ||
    (process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Microsoft/WindowsApps/blender-launcher.exe")
      : process.platform === "darwin"
        ? "/Applications/Blender.app/Contents/MacOS/Blender"
        : undefined);
  if (!exe) throw Error("Set BLENDER_BIN to Blender's executable or Store launcher.");
  return exe;
}
export async function bounded<T>(
  proc: Bun.Subprocess,
  work: () => Promise<T>,
  ms: number,
  label: string,
  pidFile?: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(label + " timed out after " + ms + " ms")), ms);
      }),
    ]);
  } catch (error) {
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    if (pidFile && existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 1 && pid !== proc.pid && pid !== process.pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (e: any) {
          if (e.code !== "ESRCH") throw e;
        }
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
export async function waitBlender(
  proc: Bun.Subprocess,
  exe: string,
  pidFile: string,
  ready: () => boolean | Promise<boolean>,
  live = false,
) {
  const launcher = exe.toLowerCase().endsWith("blender-launcher.exe");
  let stopped = false;
  try {
    await bounded(
      proc,
      async () => {
        while (!stopped && !(await ready())) {
          if (proc.signalCode || (proc.exitCode !== null && (!launcher || proc.exitCode !== 0)))
            throw Error("Blender exited without a result. Check " + pidFile);
          await Bun.sleep(200);
        }
        if (!live && !stopped) await proc.exited;
      },
      live ? 45000 : 1800000,
      "Blender " + pidFile,
      pidFile,
    );
  } finally {
    stopped = true;
  }
}
