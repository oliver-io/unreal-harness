"""Record rest-space attributes before FBX conversion, including split corners."""

import hashlib
import struct

import bpy


def record(scene, objects, manifest, out):
    start = scene.frame_current
    rigs = [o for o in objects if o.type == "ARMATURE"]
    poses = [o.data.pose_position for o in rigs]
    groups = {}
    try:
        for rig in rigs:
            rig.data.pose_position = "REST"
        scene.frame_set(scene.frame_start if manifest["animation"] else start)
        graph = bpy.context.evaluated_depsgraph_get()
        joined = bool(rigs or manifest["animation"] or manifest["morphs"])
        for obj in objects:
            if manifest["objects"][obj.name]["role"] != "mesh":
                continue
            key = "*" if joined else obj.name
            entry = groups.setdefault(
                key, {"min": [float("inf")] * 3, "max": [-float("inf")] * 3, "blocks": []}
            )
            evaluated = obj.evaluated_get(graph)
            mesh = evaluated.data
            world = evaluated.matrix_world
            rotation = world.to_3x3().inverted().transposed()
            scale = scene.unit_settings.scale_length * 100
            positions = []
            for vertex in mesh.vertices:
                p = world @ vertex.co * scale
                xyz = (p.x, -p.y, p.z)
                positions.append(xyz)
                for i, value in enumerate(xyz):
                    entry["min"][i] = min(entry["min"][i], value)
                    entry["max"][i] = max(entry["max"][i], value)
            colors = mesh.color_attributes.active_color
            normals = mesh.has_custom_normals
            if not colors and not normals:
                continue
            name = f"surface_{len(groups)}_{len(entry['blocks'])}.bin"
            with (out / name).open("wb") as file:
                for loop in mesh.loops:
                    n = (rotation @ mesh.corner_normals[loop.index].vector).normalized()
                    rgba = (
                        colors.data[loop.index if colors.domain == "CORNER" else loop.vertex_index].color_srgb
                        if colors
                        else (1, 1, 1, 1)
                    )
                    file.write(struct.pack("<10f", *positions[loop.vertex_index], n.x, -n.y, n.z, *rgba))
            with (out / name).open("rb") as file:
                entry["blocks"].append(
                    {
                        "file": name,
                        "sha256": hashlib.file_digest(file, "sha256").hexdigest(),
                        "colors": bool(colors),
                        "normals": normals,
                    }
                )
        for entry in groups.values():
            pairs = list(zip(entry.pop("min"), entry.pop("max")))
            entry.update(centre=[(a + b) / 2 for a, b in pairs], extent=[(b - a) / 2 for a, b in pairs])
        return groups
    finally:
        for rig, pose in zip(rigs, poses):
            rig.data.pose_position = pose
        scene.frame_set(start)
