"""Blender return recipe. Socket metadata stays native to Unreal."""

import json
from pathlib import Path

import bpy

OUTPUT_DIR: Path = globals()["OUTPUT_DIR"]  # Injected by the Blender recipe runner

job = json.loads((OUTPUT_DIR.parent / "job.json").read_text(encoding="utf8"))


state = json.loads((Path(job["origin"]) / "source.json").read_text(encoding="utf8"))
markers = [o for o in bpy.context.scene.objects if "ue_socket_index" in o]
if sorted(o["ue_socket_index"] for o in markers) != list(range(len(state["sockets"]))):
    raise ValueError("Missing or duplicate socket guides")
for o in markers:
    s = state["sockets"][o["ue_socket_index"]]
    if (
        json.loads(o["ue_socket"]) != s
        or not o.parent
        or o.parent_bone != o["ue_bone"]
        or any(abs(a - b) > 1e-5 for a, b in zip(o["ue_basis"], [v for row in o.matrix_basis for v in row]))
    ):
        raise ValueError("Socket guide was altered: " + o.name)
    bpy.data.objects.remove(o, do_unlink=True)
if any(o.name.startswith("SOCKET_") for o in bpy.context.scene.objects):
    raise ValueError("Unexpected socket helper. Native sockets are preserved by Unreal.")


meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
if len(meshes) != 1 or meshes[0].get("ue_source") != state["asset"]:
    raise ValueError("Expected the checked out mesh")
mesh = meshes[0]
if state.get("nanite") and mesh.get("ue_layer") != state["layer"]:
    raise ValueError("Blend file is from a different Nanite layer")
if [s.name for s in mesh.material_slots] != json.loads(mesh["ue_slots"]):
    raise ValueError("Preserve the original material slots and order")
