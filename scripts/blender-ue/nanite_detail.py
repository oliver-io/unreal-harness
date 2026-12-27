"""Keep the same slot and pivot, remove helpers and add high-frequency relief."""

import math

import bpy

for obj in list(bpy.context.scene.objects):
    if obj.type == "EMPTY":
        bpy.data.objects.remove(obj, do_unlink=True)
stone = next(o for o in bpy.context.scene.objects if o.type == "MESH")
bpy.context.view_layer.objects.active = stone
mod = stone.modifiers.new("Detail", "SUBSURF")
mod.levels = 3
bpy.ops.object.modifier_apply(modifier=mod.name)
for v in stone.data.vertices:
    v.co.z += 0.018 * math.cos(30 * v.co.x) * math.sin(25 * v.co.y)
