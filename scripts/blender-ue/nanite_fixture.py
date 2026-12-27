"""A deliberately asymmetric stone. Subdivide it in a second recipe for the high source."""

import bpy

bpy.context.scene.frame_end = 2
bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2)
stone = bpy.context.object
stone.name = "Stone"
stone.scale = (0.81, 0.6, 0.49)
stone.location = (0.12, -0.05, 0.24)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
stone.data.materials.append(bpy.data.materials.new("Granite"))
bpy.ops.object.empty_add(location=(0.12, -0.05, 0.73))
socket = bpy.context.object
socket.name = "SOCKET_Crown"
socket.parent = stone
