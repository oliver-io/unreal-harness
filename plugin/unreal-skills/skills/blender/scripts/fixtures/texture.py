from pathlib import Path

import bpy

OUTPUT_DIR = Path(globals()["OUTPUT_DIR"])
s = bpy.context.scene
bpy.ops.mesh.primitive_cube_add()
o = bpy.context.object
o.name = "Cargo"
m = bpy.data.materials.new("Paint")
m.use_nodes = True
n = m.node_tree.nodes.new("ShaderNodeTexImage")
img = bpy.data.images.new("Swatch", width=16, height=16)
img.generated_color = (0.6, 0.12, 0.035, 1)
img.filepath_raw = str(OUTPUT_DIR / "colour.png")
img.file_format = "PNG"
img.save()
n.image = bpy.data.images.load(img.filepath)
n.image.pack()
m.node_tree.links.new(n.outputs[0], m.node_tree.nodes["Principled BSDF"].inputs[0])
o.data.materials.append(m)
bpy.ops.object.empty_add(location=(0, 0, 1))
socket = bpy.context.object
socket.name = "SOCKET_Handle"
socket.parent = o
