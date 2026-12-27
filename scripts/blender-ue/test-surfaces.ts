import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { bounded } from "../../plugin/unreal-skills/skills/blender/scripts/process";
import assert from "node:assert/strict";
const [project, folder] = Bun.argv.slice(2);
assert(
  project && folder && process.env.UNREAL_ENGINE_ROOT,
  "Supply file.uproject and a new output folder",
);
const out = resolve(folder);
mkdirSync(out);
const dir = import.meta.dir;
const blender = join(dir, "../../plugin/unreal-skills/skills/blender/scripts/run.ts");
function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, ...args], { stdout: "inherit", stderr: "inherit" });
  assert.equal(result.exitCode, 0);
}
const asset = join(out, "Surface");
const skin = join(out, "Skinned");
run(blender, "build", "--recipe", join(dir, "surface_fixture.py"), "--out", asset, "--verify");
run(
  blender,
  "edit",
  join(asset, "source.blend"),
  "--recipe",
  join(dir, "skin_fixture.py"),
  "--out",
  skin,
  "--verify",
);
const preview = join(out, "preview");
const destination = "/Game/Developers/BlenderQA/Surface_" + crypto.randomUUID().replaceAll("-", "");
const args = [
  join(dir, "run.ts"),
  asset,
  skin,
  "--project",
  resolve(project),
  "--destination",
  destination,
];
run(...args, "--out", preview);
const job = join(out, "job.json");
writeFileSync(job, readFileSync(join(preview, "job.json")));
const proc = Bun.spawn(
  [
    join(process.env.UNREAL_ENGINE_ROOT, "Engine/Binaries/Win64/UnrealEditor-Cmd.exe"),
    resolve(project),
    "-run=pythonscript",
    "-script=" + join(dir, "test_surface.py"),
    "-abslog=" + join(out, "test.log"),
    "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities,GeometryScripting",
    "-DisablePlugins=UnrealMCP",
    "-nullrhi",
    "-unattended",
    "-nop4",
    "-nosplash",
    "-nosound",
    "-stdout",
  ],
  {
    env: { ...process.env, HARNESS_BLENDER_JOB: job },
    stdout: Bun.file(join(out, "test.txt")),
    stderr: "inherit",
  },
);
assert.equal(await bounded(proc, () => proc.exited, 1800000, "Surface tests"), 0);
assert(existsSync(join(out, "passed.txt")));
const fbx = join(asset, "asset.fbx");
const original = readFileSync(fbx);
try {
  writeFileSync(fbx, Buffer.concat([original, Buffer.from("changed")]));
  const changed = Bun.spawnSync([process.execPath, ...args, "--out", join(out, "rejected")]);
  assert.notEqual(changed.exitCode, 0);
  assert.match(changed.stderr.toString(), /FBX changed since verification/);
} finally {
  writeFileSync(fbx, original);
}
console.log("Surface tests passed");
