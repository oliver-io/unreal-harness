"""Blender delivery contract. Keep scene indices and measurements separate from UI state."""

import hashlib
import shutil
from pathlib import Path

import bpy
import numpy as np
from mathutils.kdtree import KDTree


def animated(block):
    data = getattr(block, "animation_data", None)
    return bool(data and (data.action or data.nla_tracks or data.drivers))


def texture_input(port):
    if len(port.links) != 1:
        return None
    link = port.links[0]
    node = link.from_node
    if node.type == "NORMAL_MAP":
        if (
            port.name != "Normal"
            or node.space != "TANGENT"
            or node.uv_map
            or node.inputs["Strength"].is_linked
            or node.inputs["Strength"].default_value != 1
            or len(node.inputs["Color"].links) != 1
        ):
            return None
        link = node.inputs["Color"].links[0]
        node = link.from_node
    if (
        node.type != "TEX_IMAGE"
        or not node.image
        or (port.name == "Normal" and link.from_socket.name != "Color")
    ):
        return None
    return {"image": node.image.name, "output": link.from_socket.name}


def channels(tree, seen=None):
    if not tree:
        return []
    seen = set() if seen is None else seen
    if tree in seen:
        return []
    seen.add(tree)
    found = []
    for node in tree.nodes:
        image = getattr(node, "image", None)
        if image:
            found.append(
                (
                    image,
                    [
                        f"{link.to_node.name}.{link.to_socket.name}"
                        for output in node.outputs
                        for link in output.links
                    ],
                )
            )
        if node.type == "GROUP":
            found.extend(channels(node.node_tree, seen))
    return found


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def material_info(objects, out, package, errors, warnings):
    mats = {slot.material for obj in objects for slot in obj.material_slots if slot.material}
    maps, materials = {}, {}
    for mat in sorted(mats, key=lambda m: m.name):
        shader = (
            next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if mat.node_tree
            else None
        )
        inputs = {}
        if shader:
            for key in ("Base Color", "Metallic", "Roughness", "Normal", "Alpha", "Emission Color"):
                port = shader.inputs.get(key)
                if port:
                    val = port.default_value
                    inputs[key] = {
                        "value": list(val) if hasattr(val, "__len__") else val,
                        "links": [link.from_node.name for link in port.links],
                        "texture": texture_input(port),
                    }
        bindings = []
        for img, targets in channels(mat.node_tree):
            bindings.append({"image": img.name, "targets": targets})
            if img in maps:
                continue
            src = Path(bpy.path.abspath(img.filepath, library=img.library))
            packed = img.packed_file
            meta = {
                "name": img.name,
                "path": str(src),
                "packed": bool(packed),
                "color_space": img.colorspace_settings.name,
                "kind": img.source,
            }
            maps[img] = meta
            if img.source != "FILE" or img.is_dirty:
                errors.append(f"{mat.name}: save or bake {img.name} as a still texture first")
            elif not packed and not src.is_file():
                errors.append(f"{mat.name}: missing texture {src}")
            else:
                meta["sha256"] = hashlib.sha256(packed.data).hexdigest() if packed else digest(src)
                if package:
                    dst = out / "textures" / (meta["sha256"] + src.suffix.lower())
                    dst.parent.mkdir(exist_ok=True)
                    if not dst.exists():
                        if packed:
                            dst.write_bytes(packed.data)
                        else:
                            shutil.copyfile(src, dst)
                    if digest(dst) != meta["sha256"]:
                        raise ValueError(f"Texture changed while packaging: {src}")
                    meta["file"] = dst.relative_to(out).as_posix()
                    img.filepath_raw = str(dst)
        materials[mat.name] = {"inputs": inputs, "images": bindings}
        if mat.node_tree and any(n.type == "GROUP" for n in mat.node_tree.nodes):
            warnings.append(f"{mat.name}: rebuild or bake shader groups for delivery")
    return materials, list(maps.values())


def inspect(scene, objects, out, package):
    errors, warnings, nodes = [], [], {}
    motion = morphs = False
    for obj in objects:
        if obj.parent and obj.parent not in objects:
            errors.append(f"{obj.name}: include parent {obj.parent.name} in selection")
        keys = getattr(obj.data, "shape_keys", None)
        morphs |= bool(keys)
        motion |= animated(obj) or animated(keys) or bool(obj.constraints)
        if animated(obj.data):
            errors.append(f"{obj.name}: bake data-block animation to a supported rig or shape keys")
        constraints = list(obj.constraints)
        if obj.pose:
            constraints.extend(c for bone in obj.pose.bones for c in bone.constraints)
        motion |= bool(constraints)
        for constraint in constraints:
            target = getattr(constraint, "target", None)
            if target and target not in objects:
                errors.append(f"{obj.name}: include constraint target {target.name} or bake the constraint")
        for block in (obj, keys):
            ad = getattr(block, "animation_data", None)
            for curve in ad.drivers if ad else []:
                for var in curve.driver.variables:
                    for target in var.targets:
                        if isinstance(target.id, bpy.types.Object) and target.id not in objects:
                            errors.append(f"{obj.name}: bake driver referencing {target.id.name}")
        if any(
            m.type in {"CLOTH", "FLUID", "SOFT_BODY", "MESH_CACHE", "MESH_SEQUENCE_CACHE", "NODES"}
            for m in obj.modifiers
        ):
            errors.append(f"{obj.name}: realize procedural geometry or bake simulation before FBX")
        nodes[obj.name] = {
            "type": obj.type,
            "parent": obj.parent.name if obj.parent else None,
            "bone": obj.parent_bone,
            "world": [list(row) for row in obj.matrix_world],
            "shapes": [k.name for k in keys.key_blocks[1:]] if keys else [],
        }
    if morphs:
        for obj in objects:
            if any(m.type != "ARMATURE" for m in obj.modifiers):
                errors.append(f"{obj.name}: apply non-skin modifiers on a copy before exporting morphs")
    materials, textures = material_info(objects, out, package, errors, warnings)
    return {
        "schema": 1,
        "objects": nodes,
        "materials": materials,
        "textures": textures,
        "animation": motion,
        "morphs": morphs,
        "errors": errors,
        "warnings": warnings,
        "timeline": [scene.frame_start, scene.frame_end],
        "frame": scene.frame_current,
        "fps": scene.render.fps / scene.render.fps_base,
        "metresPerUnit": scene.unit_settings.scale_length,
        "axes": {"forward": "-Y", "up": "Z"},
    }


def cloud(obj, graph, scale):
    ev = obj.evaluated_get(graph)
    mesh = ev.to_mesh()
    try:
        xyz = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
        mesh.vertices.foreach_get("co", xyz)
        world = np.asarray(ev.matrix_world)
        points = (xyz.reshape(-1, 3) @ world[:3, :3].T + world[:3, 3]) * scale
        if not len(points) or not np.isfinite(points).all():
            raise ValueError(f"Invalid geometry on {obj.name}")
        return points
    finally:
        ev.to_mesh_clear()


def distance(a, b):
    if a.shape == b.shape and np.array_equal(a, b):
        return 0.0
    tree = KDTree(len(b))
    for i, point in enumerate(b):
        tree.insert(point, i)
    tree.balance()
    return max(tree.find(p)[2] for p in a)


def measure(scene, objects, frames, folder, reference=False):
    """Compare unordered world-space points and pivots, including empty socket markers."""
    errors, worst = [], 0.0
    initial = scene.frame_current
    scale = scene.unit_settings.scale_length
    for frame in frames:
        scene.frame_set(frame)
        graph = bpy.context.evaluated_depsgraph_get()
        arrays = {}
        for obj in objects:
            if obj.type == "MESH":
                arrays["mesh_" + obj.name] = cloud(obj, graph, scale)
            ev = obj.evaluated_get(graph)
            arrays["origin_" + obj.name] = np.array([ev.matrix_world.translation]) * scale
            if obj.type == "EMPTY":
                arrays["axes_" + obj.name] = np.asarray(ev.matrix_world.to_quaternion().to_matrix())
            if obj.pose:
                for bone in ev.pose.bones:
                    arrays["joint_" + obj.name + "/" + bone.name] = (
                        np.array([ev.matrix_world @ bone.head]) * scale
                    )
        path = folder / f"geometry_{frame}.npz"
        if not reference:
            np.savez_compressed(path, **arrays)
            continue
        with np.load(path, allow_pickle=False) as expected:
            if set(expected.files) != set(arrays):
                errors.append(
                    f"Frame {frame}: membership differs {sorted(set(expected.files) ^ set(arrays))}"
                )
            for key, actual in arrays.items():
                if key not in expected:
                    continue
                base = expected[key]
                if key.startswith("axes_"):
                    if not np.allclose(actual, base, atol=1e-4):
                        errors.append(f"Frame {frame}: orientation differs for {key}")
                    continue
                delta = max(distance(base, actual), distance(actual, base))
                worst = max(worst, delta)
                if delta > 0.0001:
                    errors.append(f"Frame {frame}: {key} differs by {delta:.7g} m")
    scene.frame_set(initial)
    return {"errors": errors, "maximumErrorMetres": worst, "frames": frames, "toleranceMetres": 0.0001}


def compare(original, actual, check):
    errors = check["errors"]
    if original["rigs"] != actual["rigs"]:
        errors.append("Bone hierarchy changed")
    if original["fbx"]["animation"] and abs(original["fps"] - actual["fps"]) > 0.001:
        errors.append("Frame rate changed")
    expected = {m["name"]: m for m in original["meshes"]}
    for mesh in actual["meshes"]:
        name = mesh["name"]
        if name not in expected:
            continue
        for key in ("triangles", "materials", "armature", "unweighted", "unnormalized", "max_influences"):
            if mesh.get(key) != expected[name].get(key):
                errors.append(f"{name}: {key} changed")
        if len(mesh["uv_layers"]) != len(expected[name]["uv_layers"]):
            errors.append(f"{name}: UV layer count changed")
    for name, node in original["manifest"]["objects"].items():
        other = actual["manifest"]["objects"].get(name, {})
        for key in ("parent", "type", "shapes"):
            if node[key] != other.get(key):
                errors.append(f"{name}: {key} changed")
    for mat, info in original["manifest"]["materials"].items():

        def hashes(report, data):
            images = {t["name"]: t.get("sha256") for t in report["manifest"]["textures"]}
            return {images[b["image"]] for b in data.get("images", [])}

        if hashes(original, info) != hashes(actual, actual["manifest"]["materials"].get(mat, {})):
            errors.append(f"{mat}: linked texture content changed")
    errors.extend(actual["manifest"]["errors"])
    check["passed"] = not errors
