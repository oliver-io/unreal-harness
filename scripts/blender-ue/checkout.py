"""Blender recipe. Display Unreal socket frames in rest space, including bone sockets."""

import json
from pathlib import Path

import bpy
from mathutils import Matrix, Quaternion, Vector

OUTPUT_DIR: Path = globals()["OUTPUT_DIR"]  # Injected by the Blender recipe runner
data = json.loads((OUTPUT_DIR.parent / "source.json").read_text(encoding="utf8"))
scene = bpy.context.scene
meshes = [o for o in scene.objects if o.type == "MESH"]
rigs = [o for o in scene.objects if o.type == "ARMATURE"]
if len(meshes) != 1 or len(rigs) != int(not data["static"]):
    raise ValueError("Expected one base mesh and its optional skeleton")
mesh = meshes[0]
rig = rigs[0] if rigs else None
# Drop the FBX scene wrapper, which would otherwise become an extra root.
for obj in [mesh, *rigs]:
    if obj.parent and obj.parent.type == "EMPTY":
        world = obj.matrix_world.copy()
        obj.parent = None
        obj.matrix_world = world
for obj in list(scene.objects):
    if obj.type == "EMPTY":
        bpy.data.objects.remove(obj, do_unlink=True)
if not rig:
    bpy.ops.object.select_all(action="DESELECT")
    mesh.select_set(True)
    bpy.context.view_layer.objects.active = mesh
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
if data.get("nanite"):
    expected = data["nanite"][data["layer"]]
    actual = sum(len(face.vertices) - 2 for face in mesh.data.polygons)
    if expected["triangles"] != actual:
        raise ValueError(f"Wrong FBX source: expected {expected['triangles']} triangles, got {actual}")
    for i, sign in enumerate((1, -1, 1)):
        values = [v.co[i] * sign * 100 for v in mesh.data.vertices]
        if abs(min(values) - expected["min"][i]) > 0.05 or abs(max(values) - expected["max"][i]) > 0.05:
            raise ValueError("Nanite checkout bounds differ from source")
    mesh["ue_layer"] = data["layer"]
if data.get("clip"):
    scene.frame_start = 0
    scene.frame_end = data["frames"]
    scene.render.fps = round(data["frames"] / data["seconds"])
    scene.render.fps_base = scene.render.fps * data["seconds"] / data["frames"]
    scene.frame_set(0)
if rig:
    import sys

    sys.path.insert(0, str(Path(__file__).parent))
    from blender_units import convert_units

    factor = rig.scale.x
    if max(abs(x - factor) for x in rig.scale) > 1e-5 or factor <= 0:
        raise ValueError("Expected positive uniform FBX armature conversion")
    convert_units(scene, factor, 1)
    rig.data.pose_position = "REST"
bpy.context.view_layer.update()

# Blender promotes the first FBX joint to the armature object. Recreate it
# when it carried weights, otherwise vertices bound to it become unweighted.
if rig and rig.name in data["bones"] and rig.name not in rig.data.bones:
    missing = set(data["bones"]) - set(rig.data.bones.keys())
    if missing != {rig.name}:
        raise ValueError("FBX omitted bones: " + str(missing))
    residual = [(v.index, 1 - sum(g.weight for g in v.groups)) for v in mesh.data.vertices]
    if any(w > 1e-4 for _, w in residual):
        name = rig.name
        rig.name = "Armature"
        bpy.context.view_layer.objects.active = rig
        bpy.ops.object.mode_set(mode="EDIT")
        roots = [b for b in rig.data.edit_bones if not b.parent]
        root = rig.data.edit_bones.new(name)
        root.tail = (0, 0.1, 0)
        for child in roots:
            child.parent = root
        bpy.ops.object.mode_set(mode="OBJECT")
        group = mesh.vertex_groups.new(name=name)
        for idx, w in residual:
            if w > 1e-6:
                group.add([idx], w, "REPLACE")
# UE materials stay linked by slot. Discard stale DCC file paths from the exporter.
for slot in mesh.material_slots:
    mat = slot.material
    if mat and mat.node_tree:
        for node in list(mat.node_tree.nodes):
            if (
                node.type == "TEX_IMAGE"
                and node.image
                and not node.image.packed_file
                and not Path(bpy.path.abspath(node.image.filepath)).is_file()
            ):
                mat.node_tree.nodes.remove(node)


def matrix(d):
    x, y, z = d["p"]
    a, b, c, w = d["q"]
    return Matrix.LocRotScale(Vector((x, -y, z)) * 0.01, Quaternion((w, -a, b, -c)), Vector(d["s"]))


mesh["ue_source"] = data["asset"]
mesh["ue_slots"] = json.dumps([s.name for s in mesh.material_slots])
for i, s in enumerate(data["sockets"]):
    marker = bpy.data.objects.new("SOCKET_" + s["name"], None)
    scene.collection.objects.link(marker)
    marker.empty_display_type = "ARROWS"
    marker.empty_display_size = 0.075 / max(abs(v) for v in s["s"] + [0.001])
    marker.show_in_front = True
    marker["ue_socket_index"] = i
    marker["ue_socket"] = json.dumps(s)
    marker.parent = rig or mesh
    mat = matrix(s)
    if rig:
        bone = next(n for n in data["bones"] if n.casefold() == s["bone"].casefold())
        mat = matrix(data["bones"][bone]) @ mat
        if bone in rig.data.bones:
            marker.parent_type = "BONE"
            marker.parent_bone = bone
        elif bone != rig.name:
            raise ValueError("Missing socket bone " + bone)
    bpy.context.view_layer.update()
    marker.matrix_world = mat
    bpy.context.view_layer.update()
    if max(abs(a - b) for ra, rb in zip(mat, marker.matrix_world) for a, b in zip(ra, rb)) > 1e-4:
        raise ValueError("Socket could not be represented in Blender: " + marker.name)
    marker["ue_bone"] = marker.parent_bone
    marker["ue_basis"] = [v for row in marker.matrix_basis for v in row]
    marker.lock_location = marker.lock_rotation = marker.lock_scale = (True,) * 3
if rig:
    rig.data.pose_position = "POSE"
bpy.context.view_layer.update()
