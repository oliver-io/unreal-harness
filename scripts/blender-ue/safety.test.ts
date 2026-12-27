import { expect, test } from "bun:test";
import { checkBuild, checkEditors } from "./guard";
import { bounded, waitBlender } from "../../plugin/unreal-skills/skills/blender/scripts/process";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("editor guard handles quoted paths, project names and other projects", () => {
  const project = "D:/My Project/Demo.uproject";
  const check = (command: string) => checkEditors(project, [{ CommandLine: command, ProcessId: 42 }]);
  for (const arg of [
    '"D:/My Project/Demo.uproject"',
    '-project="D:\\My Project\\DEMO.uproject"',
    "Demo",
  ]) {
    expect(() => check('"C:/My Engine/UnrealEditor.exe" ' + arg)).toThrow("PID 42");
  }
  check("UnrealEditor.exe Other.uproject");
  expect(() => check("")).toThrow("PID 42");
  checkEditors(project, [{ CommandLine: "", ProcessId: 42, HasExited: true }]);
});
test("active builds and unknown server responses block saving", async () => {
  let result: unknown = { in_progress: true };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(result) });
  const url = server.url.href;
  try {
    await expect(checkBuild(url)).rejects.toThrow("Build active");
    result = {};
    await expect(checkBuild(url)).rejects.toThrow("unknown");
    result = { in_progress: false };
    await checkBuild(url);
  } finally {
    await server.stop(true);
  }
  await checkBuild(url);
});
test("timeout ends the commandlet while still running", async () => {
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"]);
  await expect(bounded(child, () => child.exited, 100, "commandlet")).rejects.toThrow("timed out");
  await child.exited;
  expect(child.exitCode === 0).toBeFalse();
});
test("launcher exit does not end a job and timeout kills the recorded child", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
  const file = join(dir, "blender.pid");
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"]);
  try {
    writeFileSync(file, String(child.pid));
    const launcher = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await launcher.exited;
    let ready = false;
    setTimeout(() => (ready = true), 100);
    await waitBlender(launcher, "blender-launcher.exe", file, () => ready);
    expect(child.exitCode).toBeNull();
    await expect(bounded(launcher, () => child.exited, 100, "Blender", file)).rejects.toThrow(
      "timed out",
    );
    await child.exited;
    expect(child.exitCode === 0).toBeFalse();
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
    unlinkSync(file);
    rmdirSync(dir);
  }
});
