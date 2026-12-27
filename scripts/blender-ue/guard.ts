/** Commandlets must not write through a second owner of a project's packages. */
import { basename, resolve } from "node:path";

export function targetsProject(command: string, project: string) {
  const name = basename(project, ".uproject").toLowerCase();
  const tokens = command.match(/(?:[^"\s]+|"[^"]*")+/g) ?? [];
  return tokens.slice(1).some((raw) => {
    const arg = raw
      .replaceAll('"', "")
      .replace(/^-?project=/i, "")
      .replaceAll("\\", "/")
      .toLowerCase();
    return (
      arg === name ||
      arg === name + ".uproject" ||
      arg.endsWith("/" + name + ".uproject") ||
      arg === resolve(project).replaceAll("\\", "/").toLowerCase()
    );
  });
}
export function checkEditors(
  project: string,
  editors: { CommandLine: string; ProcessId: number; HasExited?: boolean }[],
) {
  for (const editor of editors) {
    // Windows can retain a terminated process with no command line while handles remain open.
    if (editor.HasExited === true) continue;
    if (!editor.CommandLine || targetsProject(editor.CommandLine, project))
      throw Error(
        "Close the project editor before writing (PID " +
          editor.ProcessId +
          "). Preview remains available.",
      );
  }
}
export async function guardWrite(project: string) {
  const proc = Bun.spawnSync(
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `
 $ErrorActionPreference='Stop'
 [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
 $editors=@(Get-CimInstance Win32_Process -Filter "Name LIKE 'UnrealEditor%.exe'" | Where-Object { $_.Name -notmatch '-Cmd' } | Select-Object ProcessId,CommandLine,@{Name='HasExited';Expression={
   (Get-Process -Name UnrealEditor* | Where-Object Id -eq $_.ProcessId).HasExited
 }})
 ConvertTo-Json -InputObject $editors -Compress`,
    ],
    { timeout: 45000 },
  );
  if (proc.exitCode !== 0)
    throw Error(
      "Cannot check running editors: " + (proc.stderr.toString() || proc.signalCode || proc.exitCode),
    );
  checkEditors(project, JSON.parse(proc.stdout.toString()));
  await checkBuild();
}
export async function checkBuild(url = "http://127.0.0.1:8765/build/status") {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  } catch (error: any) {
    if (error.code === "ConnectionRefused" || error.code === "ECONNREFUSED") return;
    throw error;
  }
  if (!response.ok) throw Error("Cannot establish build status: " + response.status);
  const state = (await response.json()) as { in_progress: boolean };
  if (state.in_progress !== false)
    throw Error("Build active or status unknown. Retry after the build finishes.");
}

if (import.meta.main) await guardWrite(Bun.argv[2]);
