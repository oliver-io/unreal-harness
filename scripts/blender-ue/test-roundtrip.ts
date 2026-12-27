/** Exercise native Unreal sockets, editing, copy, stale work, animation and LODs. */
import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const { values: o } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    project: { type: "string" },
    out: { type: "string" },
    fixtures: { type: "string" },
  },
});
assert.ok(
  o.project && o.out && o.fixtures,
  "Use --project PROJECT --out NEW --fixtures /Game/.../Test_... from test.ts",
);
const out = resolve(o.out);
mkdirSync(resolve(out, ".."), { recursive: true });
mkdirSync(out);
const dst =
  "/Game/Developers/BlenderQA/Trip_" + crypto.randomUUID().replaceAll("-", "");
const cli = join(import.meta.dir, "roundtrip.ts");
const read = (dir: string, name = "comparison.json") =>
  JSON.parse(readFileSync(join(out, dir, name), "utf8"));
function run(...args: string[]) {
  const p = Bun.spawnSync([process.execPath, ...args], {
    stdout: "inherit",
    stderr: "inherit",
  });
  assert.equal(p.exitCode, 0, args.join(" "));
}
function checkout(asset: string, dir: string, ...args: string[]) {
  run(
    cli,
    "checkout",
    asset,
    "--project",
    o.project!,
    "--out",
    join(out, dir),
    ...args,
  );
}
function deliver(dir: string, job: string, ...args: string[]) {
  run(
    cli,
    "return",
    join(out, dir),
    "--out",
    join(out, job),
    "--write",
    ...args,
  );
  return read(job);
}
console.log("Round-trip QA assets", dst);
checkout(o.fixtures + "/texture/texture", "box");
const copy = deliver("box", "copy", "--to", dst + "/SocketCopy");
assert.equal(copy.after.sockets[0].name, "Handle");
assert.deepEqual(copy.after.sockets, copy.before.sockets);
const recipes = join(
  import.meta.dir,
  "../../plugin/unreal-skills/skills/blender/scripts/run.ts",
);
const omit = join(out, "omit.py");
writeFileSync(
  omit,
  `import bpy
o=next(o for o in bpy.context.scene.objects if 'ue_socket_index' in o)
bpy.data.objects.remove(o,do_unlink=True)
`,
);
run(
  recipes,
  "edit",
  join(out, "box/work/source.blend"),
  "--recipe",
  omit,
  "--out",
  join(out, "missing"),
);
const rejected = Bun.spawnSync([
  process.execPath,
  cli,
  "return",
  join(out, "box"),
  "--blend",
  join(out, "missing/source.blend"),
  "--to",
  dst + "/Invalid",
  "--out",
  join(out, "rejected"),
]);
assert.notEqual(rejected.exitCode, 0);
assert.match(
  read("rejected", "delivery/result.json").error,
  /Missing or duplicate socket guides/,
);
checkout(dst + "/SocketCopy", "editable");
const recipe = join(out, "edit.py");
writeFileSync(
  recipe,
  `import bpy
for vertex in next(x for x in bpy.context.scene.objects if x.type=="MESH").data.vertices:
    if vertex.co.y>0: vertex.co.y+=.25
`,
);
run(
  join(
    import.meta.dir,
    "../../plugin/unreal-skills/skills/blender/scripts/run.ts",
  ),
  "edit",
  join(out, "editable/work/source.blend"),
  "--recipe",
  recipe,
  "--out",
  join(out, "edited"),
);
const changed = deliver(
  "editable",
  "write",
  "--in-place",
  "--blend",
  join(out, "edited/source.blend"),
);
assert.ok(
  Math.abs(changed.after.centre[1] - changed.before.centre[1] + 12.5) < 0.001,
);
assert.deepEqual(changed.after.sockets, copy.after.sockets);
const stale = Bun.spawnSync([
  process.execPath,
  cli,
  "return",
  join(out, "editable"),
  "--in-place",
  "--out",
  join(out, "stale"),
]);
assert.notEqual(stale.exitCode, 0);
assert.match(
  readFileSync(join(out, "stale/failure.txt"), "utf8"),
  /Source changed since checkout/,
);
checkout(o.fixtures + "/variants/variants_Stone", "stone");
const rock = deliver("stone", "stoneCopy", "--to", dst + "/Stone");
assert.equal(rock.after.lods.length, 3);
assert.deepEqual(rock.after.collision, rock.before.collision);
checkout(
  o.fixtures + "/coffer/coffer",
  "rig",
  "--clip",
  o.fixtures + "/coffer/coffer_Anim",
);
const chest = deliver("rig", "animated", "--to", dst + "/AnimatedChest");
assert.equal(chest.errors.samples, 25);
assert.equal(chest.after.skeleton, chest.before.skeleton);
const rig = join(out, "rig.py");
writeFileSync(
  rig,
  `import bpy
mesh=next(o for o in bpy.context.scene.objects if o.type=='MESH')
bpy.ops.object.armature_add()
rig=bpy.context.object
rig.name='Hinge'
mesh.parent=rig
mesh.modifiers.new('Skin','ARMATURE').object=rig
mesh.vertex_groups.new(name='Bone').add(list(range(len(mesh.data.vertices))),1,'REPLACE')
scene=bpy.context.scene
scene.frame_start=1
scene.frame_end=25
bone=rig.pose.bones['Bone']
bone.rotation_mode='XYZ'
for frame,angle in [(1,0),(25,.4)]:
    bone.rotation_euler[0]=angle
    bone.keyframe_insert(data_path='rotation_euler',frame=frame)
scene.frame_set(1)
`,
);
run(
  recipes,
  "edit",
  join(out, "box/work/source.blend"),
  "--recipe",
  rig,
  "--out",
  join(out, "skin"),
);
const converted = deliver(
  "box",
  "converted",
  "--blend",
  join(out, "skin/source.blend"),
  "--new-rig",
  "--to",
  dst + "/New/Moving",
);
assert.equal(converted.after.sockets[0].bone, "Hinge");
assert.equal(converted.after.sockets[0].name, "Handle");
checkout(converted.target, "withSocket", "--clip", converted.animation);
const pose = join(out, "pose.py");
writeFileSync(
  pose,
  `import bpy
rig=next(o for o in bpy.context.scene.objects if o.type=='ARMATURE')
bone=rig.pose.bones['Bone']
bpy.context.scene.frame_set(12)
bone.rotation_mode='QUATERNION'
from mathutils import Quaternion
bone.rotation_quaternion=Quaternion((1,0,0),.68)
bone.keyframe_insert(data_path='rotation_quaternion',frame=12)
bpy.context.scene.frame_set(0)
`,
);
run(
  recipes,
  "edit",
  join(out, "withSocket/work/source.blend"),
  "--recipe",
  pose,
  "--out",
  join(out, "keyed"),
);
const edited = deliver(
  "withSocket",
  "poseCopy",
  "--blend",
  join(out, "keyed/source.blend"),
  "--to",
  dst + "/Keyed",
);
assert.deepEqual(edited.after.sockets, converted.after.sockets);
assert.notDeepEqual(
  edited.motion[12].bones.Bone.rotation,
  converted.motion[12].bones.Bone.rotation,
);
console.log("Round trip passed", dst);
