"""Bind the surface fixture to a rigid bone for the skeletal import test."""

import bpy

obj = next(o for o in bpy.context.scene.objects if o.type == "MESH")
bpy.ops.object.armature_add()
arm = bpy.context.object
arm.name = "Skin"
obj.parent = arm
obj.modifiers.new("Skin", "ARMATURE").object = arm
obj.vertex_groups.new(name="Bone").add(list(range(len(obj.data.vertices))), 1, "REPLACE")
bpy.context.scene.frame_end = 2
