/** Exercise fresh packages only. No writes to pre-existing art or saved levels. */
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
const [project, folder] = Bun.argv.slice(2);
assert(project && folder, "Specify project.uproject and a new test directory");
const root = resolve(folder);
mkdirSync(root);
const dest = "/Game/Developers/BlenderQA/Nanite_" + crypto.randomUUID().replaceAll("-", "");
console.log(dest);
const dir = import.meta.dir;
const blender = join(dir, "../../plugin/unreal-skills/skills/blender/scripts/run.ts");
const delivery = join(dir, "run.ts"),
  trip = join(dir, "roundtrip.ts");
function job(name: string, ...args: string[]) {
  const out = join(root, name);
  const result = Bun.spawnSync([process.execPath, ...args, "--out", out], {
    stdout: "inherit",
    stderr: "inherit",
  });
  assert.equal(result.exitCode, 0, name);
  return out;
}
function read(dir: string, name: string) {
  return JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
}
const low = job("Low", blender, "build", "--recipe", join(dir, "nanite_fixture.py"), "--verify");
const high = job(
  "High",
  blender,
  "edit",
  join(low, "source.blend"),
  "--recipe",
  join(dir, "nanite_detail.py"),
  "--verify",
);
const common = ["--nanite", "--project", resolve(project), "--destination", dest];
for (const mode of ["apply", "read", "update", "read"] as const) {
  const n = mode === "read" ? crypto.randomUUID() : mode;
  const one = job("one-" + n, delivery, high, ...common, "--fallback-percent", "12", "--mode", mode);
  const dual = job("dual-" + n, delivery, low, ...common, "--high-res", high, "--mode", mode);
  const a = read(one, "assets").High.meshes.High.nanite;
  const b = read(dual, "assets").Low.meshes.Low.nanite;
  assert(a.fallback.triangles < a.base.triangles);
  assert.equal(a.base.triangles, 7680);
  assert.equal(b.base.triangles, 80);
  assert.equal(b.high.triangles, 7680);
}
const recipe = join(root, "edit.py");
writeFileSync(
  recipe,
  `import bpy
mesh=next(o for o in bpy.context.scene.objects if o.type=="MESH")
for v in mesh.data.vertices:
    v.co.x*=1.15
`,
);
for (const [name, asset, selected] of [
  ["Single", "High", "base"],
  ["Detailed", "Low", "high"],
  ["Coarse", "Low", "base"],
]) {
  const checkout = job(
    name,
    trip,
    "checkout",
    dest + "/" + asset + "/" + asset,
    "--project",
    resolve(project),
    ...(name === "Coarse" ? ["--layer", "base"] : []),
  );
  const state = read(checkout, "source");
  assert.equal(state.layer, selected);
  const edited = job(
    name + "Edit",
    blender,
    "edit",
    join(checkout, "work/source.blend"),
    "--recipe",
    recipe,
  );
  const out = job(
    name + "Return",
    trip,
    "return",
    checkout,
    "--blend",
    join(edited, "source.blend"),
    "--to",
    dest + "/Copies/" + name,
    "--write",
  );
  const { before, after } = read(out, "comparison");
  assert.notEqual(before.nanite[selected].geometry, after.nanite[selected].geometry);
  assert(Math.abs(after.nanite[selected].max[0] - before.nanite[selected].max[0] * 1.15) < 0.05);
  assert.equal(after.nanite.settings, before.nanite.settings);
  assert.equal(before.sockets.length, asset === "Low" ? 1 : 0);
  assert.deepEqual(after.sockets, before.sockets);
  assert.equal(after.nanite.fallback.geometry === before.nanite.fallback.geometry, selected === "high");
  assert.deepEqual(after.materials, before.materials);
  assert.deepEqual(after.collision, before.collision);
  const other = selected === "base" ? "high" : "base";
  assert.deepEqual(after.nanite[other], before.nanite[other]);
  assert.equal(read(join(out, "reload"), "complete"), "reload");
}
console.log("Nanite round trips passed", dest);
