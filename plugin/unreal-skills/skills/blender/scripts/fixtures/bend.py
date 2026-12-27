import bpy

s = bpy.context.scene
s.unit_settings.system = "METRIC"
s.unit_settings.scale_length = 0.01
s.frame_start = 1
s.frame_end = 31
s.render.fps = 30
bpy.ops.object.armature_add(enter_editmode=True)
r = bpy.context.object
a = r.data.edit_bones[0]
a.name = "root"
a.tail = (0, 0, 50)
b = r.data.edit_bones.new("tip")
b.head = a.tail
b.tail = (0, 0, 100)
b.parent = a
b.use_connect = True
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.mesh.primitive_cube_add(size=1)
o = bpy.context.object
for v in o.data.vertices:
    v.co.x *= 10
    v.co.y *= 20
    v.co.z = 50 + 100 * v.co.z
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.subdivide(number_cuts=3)
bpy.ops.object.mode_set(mode="OBJECT")
for name in ["root", "tip"]:
    g = o.vertex_groups.new(name=name)
    for v in o.data.vertices:
        w = max(0, min(1, (v.co.z - 25) / 50))
        g.add([v.index], w if name == "tip" else 1 - w, "REPLACE")
o.parent = r
o.modifiers.new("Bend", "ARMATURE").object = r
b = r.pose.bones["tip"]
b.rotation_mode = "XYZ"
for f, ang in [(1, 0), (31, 1.3)]:
    b.rotation_euler.x = ang
    b.keyframe_insert("rotation_euler", frame=f)
s.frame_set(1)
