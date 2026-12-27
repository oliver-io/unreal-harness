/** End-to-end Blender integration check. Runs in clean processes, never connects to an editor. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "tmp/blender-" + crypto.randomUUID());
mkdirSync(resolve(root, ".."), {recursive:true});
mkdirSync(root);
const dir = import.meta.dir;
function run(name:string, args:string[], expectFailure = false) {
  const out = join(root, name);
  const p = Bun.spawnSync([process.execPath, join(dir,"run.ts"), "--out",out,...args], {
    stdout:"pipe", stderr:"pipe",
  });
  if (expectFailure) {
    assert.notEqual(p.exitCode, 0);
    return p.stderr.toString();
  }
  assert.equal(p.exitCode, 0, p.stderr.toString().slice(-1800));
  return JSON.parse(readFileSync(join(out, "result.json"),"utf8"));
}
const source = join(root, "build", "source.blend");
const fbx = join(root, "build", "asset.fbx");
const frames = ["--frames", "1,13,25"];
const build = run("build", ["build","--recipe",join(dir,"coffer.py"),"--review","--size","640","--export",...frames]);
assert.equal(build.images.length,12);
for (const file of build.images) {
  const png = readFileSync(join(root,"build",file));
  assert.equal(png.toString("ascii",1,4),"PNG");
  assert.equal(png.readUInt32BE(16),640);
  assert.equal(png.readUInt32BE(20),640);
}
assert.ok(!readFileSync(join(root,"build",build.images[3])).equals(readFileSync(join(root,"build",build.images[11]))));
assert.ok(build.fbx.animation && statSync(fbx).size>0);
const inputStamp = statSync(source).mtimeMs;
const original = run("reload", ["inspect",source,...frames]);
const imported = run("roundtrip", ["inspect",fbx,...frames]);
let worst = 0;
for (const scene of [build, original, imported]) {
  assert.equal(scene.meshes.length,39);
  assert.deepEqual(scene.rigs.Coffer, {base:null,lid:"base"});
  assert.equal(scene.meshes.reduce((n:number,m:any)=>n+m.triangles,0),4368);
  for (const mesh of scene.meshes) {
    assert.equal(mesh.armature,"Coffer");
    assert.equal(mesh.unweighted + mesh.unnormalized + mesh.degenerate_faces + mesh.non_manifold_edges,0,mesh.name);
    assert.ok(mesh.uv_layers.length);
    assert.equal(mesh.zero_area_uv_faces,0);
  }
  assert.ok(scene.samples[2].centres.Cover[2] - scene.samples[0].centres.Cover[2] > .38);
  for (const [i,sample] of scene.samples.entries()) {
    assert.equal(sample.frame,[1,13,25][i]);
    assert.ok(Math.abs(sample.centres.Floor[2] - .02) < .00001);
    for (const [name,xyz] of Object.entries(build.samples[i].centres)) {
      const errors = (xyz as number[]).map((v,k)=>v-sample.centres[name][k]);
      worst = Math.max(worst,Math.hypot(...errors));
    }
  }
}
assert.ok(worst < .0001, "Round trip displaced a part by " + worst + " m");
assert.match(run("reload",["inspect",source],true),/EEXIST|already exists/i);
assert.match(run("missing",["inspect",source,"--collection","NotPresent"],true),/NotPresent/);
assert.equal(statSync(source).mtimeMs,inputStamp);
console.log(JSON.stringify({root, maximumCentreErrorMetres:worst, result:"passed"}));
