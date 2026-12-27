/** Run against real Blender. All inputs are generated under one new scratch root. */
import assert from "node:assert/strict";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? join("tmp", "blender", "check-" + crypto.randomUUID()));
mkdirSync(resolve(root, ".."), { recursive: true });
mkdirSync(root);
const dir = import.meta.dir;
const fixture = (name: string) => join(dir, "fixtures", name + ".py");
const path = (name: string, file = "source.blend") => join(root, name, file);
const read = (name: string, file = "result.json") => JSON.parse(readFileSync(path(name, file), "utf8"));
function run(name: string, args: string[], failure?: RegExp) {
  console.log(name);
  const p = Bun.spawnSync([process.execPath, join(dir, "run.ts"), ...args, "--out", join(root, name)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const log = p.stderr.toString() + p.stdout.toString();
  if (failure) {
    assert.notEqual(p.exitCode, 0, log);
    assert.match(log, failure);
    if (name === "lost-motion") assert.equal(read(name, "manifest.json").verification.passed, false);
    else assert.ok(!existsSync(path(name, "asset.fbx")));
    return;
  }
  assert.equal(p.exitCode, 0, log);
  const result = read(name);
  if (args.includes("--verify")) assert.ok(read(name, "manifest.json").verification.passed);
  return result;
}
function video(name: string, frames: number) {
  const p = Bun.spawnSync([
    "ffprobe",
    "-v",
    "error",
    "-show_entries",
    "stream=nb_frames",
    "-of",
    "csv=p=0",
    path(name, "review-0.mp4"),
  ]);
  assert.equal(Number(p.stdout.toString().trim()), frames);
}
const source = run("source", ["build", "--recipe", fixture("test")]);
assert.ok(source.manifest.warnings.some((w: string) => w.includes("Stacked: UVMap UV overlap")));
const selected = (collection: string) => [
  "export",
  path("source"),
  "--collection",
  collection,
  "--verify",
];
run("child", selected("Child"), /include parent Animated/);
run("absent", selected("MissingTexture"), /missing texture/);
run("lost-motion", selected("Displaced"), /mesh_Displaced differs/);
for (const name of ["Morph", "Animated"]) {
  const result = run(name, [...selected(name), ...(name === "Morph" ? ["--all-frames"] : [])]);
  if (name === "Morph") assert.equal(result.manifest.verification.frames.length, 31);
  assert.ok(result.fbx.animation);
  const reload = read(name + "/reload");
  assert.equal(reload.fps, 30);
  const end = reload.samples.at(-1);
  assert.ok(name === "Morph" ? end.bounds[1][2] > 0.74 : end.centres.Animated[0] > 2.99);
}
const bend = run("bend", [
  "build",
  "--recipe",
  fixture("bend"),
  "--verify",
  "--video",
  "--frames",
  "1,16,31",
  "--speed",
  "0.5",
  "--size",
  "256",
  "--overlays",
  "bones",
]);
assert.ok(Math.abs(bend.scale_length - 0.01) < 1e-6);
assert.equal(bend.meshes[0].max_influences, 2);
video("bend", 62);
const texture = run("texture", ["build", "--recipe", fixture("texture"), "--verify"]);
assert.ok(texture.manifest.textures[0].packed);
assert.equal(texture.manifest.objects.SOCKET_Handle.role, "socket");
mkdirSync(join(root, "relocated"));
copyFileSync(path("texture", "asset.fbx"), path("relocated", "asset.fbx"));
cpSync(path("texture", "textures"), path("relocated", "textures"), { recursive: true });
const moved = run("moved", ["validate", path("relocated", "asset.fbx")]);
assert.equal(moved.manifest.textures[0].sha256, texture.manifest.textures[0].sha256);
assert.equal(
  resolve(moved.manifest.textures[0].path),
  resolve(path("relocated", texture.manifest.textures[0].file)),
);
const stamp = statSync(path("texture")).mtimeMs;
const edited = run("edited", [
  "edit",
  path("texture"),
  "--recipe",
  fixture("revise"),
  "--compare",
  path("texture"),
  "--camera",
  "2,-4,1",
  "--size",
  "256",
  "--focus",
  "Cargo",
  "--zoom",
  "1.1",
]);
assert.ok(edited.meshes[0].dimensions[0] > 2.7);
assert.equal(stamp, statSync(path("texture")).mtimeMs);
assert.equal(readFileSync(path("edited", "compare_0001_custom.png")).readUInt32BE(16), 512);
const variants = run("variants", [
  "build",
  "--recipe",
  fixture("variants"),
  "--verify",
  "--overlays",
  "collision,normals",
  "--wire",
  "--turntable",
  "6",
  "--size",
  "192",
]);
assert.ok(variants.manifest.objects.UCX_Stone_00.role === "collision");
assert.ok(
  variants.meshes[0].triangles > variants.meshes[1].triangles &&
    variants.meshes[1].triangles > variants.meshes[2].triangles,
);
video("variants", 6);
console.log(JSON.stringify({ root, passed: true }));
