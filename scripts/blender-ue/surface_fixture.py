"""Regression asset with split normals, vertex colours, masked colour and tangent normal."""

from pathlib import Path

import bpy
from mathutils import Vector

output = Path(globals()["OUTPUT_DIR"])
bpy.ops.mesh.primitive_cube_add(location=(0.3, 0.2, 0.1))
obj = bpy.context.object
obj.name = "Surface"
bpy.context.scene.frame_end = 2
obj.scale = (0.7, 0.45, 0.3)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
mesh = obj.data
colors = mesh.color_attributes.new(name="Tint", type="BYTE_COLOR", domain="CORNER")
for loop in mesh.loops:
    colors.data[loop.index].color_srgb = (
        (0.65, 0.2, 0.1, 0.8) if loop.vertex_index % 2 else (0.1, 0.45, 0.9, 1)
    )
mesh.normals_split_custom_set(
    [(p.normal + Vector((0.12, 0.08, 0.05))).normalized() for p in mesh.polygons for _ in p.loop_indices]
)
mat = bpy.data.materials.new("Surface")
mat.use_nodes = True
obj.data.materials.append(mat)
tree = mat.node_tree
shader = tree.nodes.get("Principled BSDF")


def texture(name, color):
    img = bpy.data.images.new(name, width=16, height=16, alpha=True)
    img.generated_color = color
    img.filepath_raw = str(output / (name + ".png"))
    img.file_format = "PNG"
    img.save()
    node = tree.nodes.new("ShaderNodeTexImage")
    node.image = bpy.data.images.load(img.filepath)
    node.image.pack()
    return node


t = texture("Tint", (0.3, 0.6, 0.8, 0.25))
tree.links.new(t.outputs["Color"], shader.inputs["Base Color"])
tree.links.new(t.outputs["Alpha"], shader.inputs["Alpha"])
n = texture("Normals", (0.5, 0.5, 1, 1))
n.image.colorspace_settings.name = "Non-Color"
normal = tree.nodes.new("ShaderNodeNormalMap")
tree.links.new(n.outputs["Color"], normal.inputs["Color"])
tree.links.new(normal.outputs["Normal"], shader.inputs["Normal"])
