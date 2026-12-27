import bpy

s = bpy.context.scene
s.name = "Audit"
s.frame_start = 10
s.frame_end = 40
s.render.fps = 30


def cube(name):
    c = bpy.data.collections.new(name)
    s.collection.children.link(c)
    bpy.ops.mesh.primitive_cube_add(size=0.5)
    ob = bpy.context.object
    ob.name = name
    s.collection.objects.unlink(ob)
    c.objects.link(ob)
    return ob


a = cube("Animated")
for frame, x in [(10, 0), (40, 3)]:
    a.location.x = x
    a.keyframe_insert("location", frame=frame)
b = cube("Child")
b.parent = a
b.location.y = 1
m = cube("Morph")
m.shape_key_add(name="Basis")
k = m.shape_key_add(name="Stretch")
for v in k.data:
    v.co.z *= 3
for frame, val in [(10, 0), (40, 1)]:
    k.value = val
    k.keyframe_insert("value", frame=frame)
t = cube("MissingTexture")
mat = bpy.data.materials.new("Wood")
mat.use_nodes = True
img = bpy.data.images.new("Missing", 8, 8)
img.source = "FILE"
img.filepath = "//absent.png"
n = mat.node_tree.nodes.new("ShaderNodeTexImage")
n.image = img
mat.node_tree.links.new(n.outputs[0], mat.node_tree.nodes["Principled BSDF"].inputs[0])
t.data.materials.append(mat)
t.scale.x = -1
uv = cube("Stacked")
layer = uv.data.uv_layers.active
for face in uv.data.polygons:
    for idx, coord in zip(face.loop_indices, [(0, 0), (1, 0), (1, 1), (0, 1)]):
        layer.uv[idx].vector = coord
# A non-rigid modifier whose animation FBX cannot represent as object transforms.
obj = cube("Displaced")
mod = obj.modifiers.new("Pulse", "DISPLACE")
for frame, strength in [(10, 0), (25, 0.1), (40, 0)]:
    mod.strength = strength
    mod.keyframe_insert("strength", frame=frame)
s.frame_set(10)
