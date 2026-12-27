/** Integration suite. Creates fresh QA assets in the explicitly selected project. */
import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";

const { values: opt } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    project: { type: "string" },
    out: { type: "string" },
    render: { type: "boolean" },
  },
});
assert.ok(opt.project && opt.out, "Use --project path.uproject --out NEW_FOLDER [--render]");
const root = resolve(opt.out);
mkdirSync(resolve(root, ".."), { recursive: true });
mkdirSync(root);
const tools = resolve(import.meta.dir, "../../plugin/unreal-skills/skills/blender/scripts");
const batch = join(root, "sources");
function run(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, ...args], { stdout: "inherit", stderr: "inherit" });
  assert.equal(p.exitCode, 0, args.join(" "));
}
run(join(tools, "readiness.ts"), batch);
run(
  join(tools, "run.ts"),
  "build",
  "--recipe",
  join(tools, "coffer.py"),
  "--all-frames",
  "--out",
  join(batch, "coffer"),
);
const dirs = ["texture", "variants", "Animated", "Morph", "bend", "coffer"].map((n) => join(batch, n));
const destination = "/Game/Developers/BlenderQA/Test_" + crypto.randomUUID().replaceAll("-", "");
console.log("Test assets: " + destination);
const runs: string[] = [];
for (const [index, mode] of ["apply", "read", "update", "read"].entries()) {
  if (mode === "update") {
    // A byte-identical reimport would also pass when UE leaves the old clip untouched.
    const recipe = join(root, "shorten.py");
    await Bun.write(
      recipe,
      `import bpy
obj = bpy.data.objects['Animated']
obj.animation_data_clear()
for frame, x in ((10, 0), (40, 2.25)):
    obj.location.x = x
    obj.keyframe_insert('location', frame=frame)
bpy.context.scene.frame_set(10)
`,
    );
    const revised = join(root, "changed", "Animated");
    run(
      join(tools, "run.ts"),
      "edit",
      join(batch, "source", "source.blend"),
      "--collection",
      "Animated",
      "--recipe",
      recipe,
      "--out",
      revised,
      "--verify",
    );
    dirs[dirs.indexOf(join(batch, "Animated"))] = revised;
  }
  const out = join(root, index + "-" + mode);
  const args = [
    join(import.meta.dir, "run.ts"),
    ...dirs,
    "--project",
    opt.project,
    "--destination",
    destination,
    "--out",
    out,
    "--mode",
    mode,
  ];
  if (index === 3 && opt.render) args.push("--render");
  run(...args);
  runs.push(out);
  run(join(import.meta.dir, "check.ts"), "--changed-after-two", ...runs);
}
