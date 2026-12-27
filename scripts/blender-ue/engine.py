"""Unreal Python commandlet for verified Blender packages. No persistent editor settings."""

import json
import math
import os
import re
import sys
import traceback
from pathlib import Path

import unreal as ue

sys.path.insert(0, str(Path(__file__).parent))
import nanite
from surface import check_surface

library = ue.EditorAssetLibrary
materials = ue.MaterialEditingLibrary
registry = ue.AssetRegistryHelpers.get_asset_registry()
tag = "BlenderHarnessSource"


def guard_save(project):
    # Imports can take minutes. Recheck ownership immediately before the save.
    import subprocess

    subprocess.run(
        [os.environ["HARNESS_BLENDER_BUN"], str(Path(__file__).with_name("guard.ts")), str(project)],
        check=True,
        timeout=55,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def require(ok, message):
    if not ok:
        raise ValueError(message)


def assets(folder):
    entries = registry.get_assets_by_path(folder, True)
    return [e.get_asset() for e in entries]


def clean(name):
    return re.sub(r"[^A-Za-z0-9_]", "_", name)


def match(objects, name):
    exact = [o for o in objects if o.get_name() == name]
    options = exact or [o for o in objects if o.get_name().endswith("_" + clean(name))]
    require(len(options) == 1, f"Expected one asset for {name}, found {options}")
    return options[0]


def configure_import(data):
    data.set_editor_properties(
        {
            "import_rotation": ue.Rotator(),
            "import_translation": ue.Vector(),
            "import_uniform_scale": 1.0,
            "convert_scene": True,
            "convert_scene_unit": False,
            "force_front_x_axis": False,
        }
    )
    if isinstance(data, (ue.FbxStaticMeshImportData, ue.FbxSkeletalMeshImportData)):
        data.set_editor_properties(
            {
                "vertex_color_import_option": ue.VertexColorImportOption.REPLACE,
                "normal_import_method": ue.FBXNormalImportMethod.FBXNIM_IMPORT_NORMALS,
                "transform_vertex_to_absolute": True,
                "bake_pivot_in_vertex": False,
            }
        )


def import_fbx(item, manifest, folder, update, target=None, animation=None):
    sk = item["skeletal"]
    ui = ue.FbxImportUI()
    ui.automated_import_should_detect_type = False
    ui.import_mesh = True
    ui.import_as_skeletal = sk
    ui.mesh_type_to_import = (
        ue.FBXImportType.FBXIT_SKELETAL_MESH if sk else ue.FBXImportType.FBXIT_STATIC_MESH
    )
    ui.original_import_type = ui.mesh_type_to_import
    ui.import_animations = manifest["animation"] and target is None
    if target is not None and sk:
        ui.skeleton = target.skeleton
    ui.set_editor_property("create_physics_asset", False)
    ui.skeletal_mesh_import_data.set_editor_property("import_morph_targets", True)
    ui.static_mesh_import_data.combine_meshes = False
    ui.static_mesh_import_data.auto_generate_collision = False
    configure_import(ui.skeletal_mesh_import_data if sk else ui.static_mesh_import_data)
    if update:
        # Unattended reimport uses the asset's saved settings (EditorFactories.cpp).
        for existing in [target] if target else assets(folder):
            if isinstance(existing, (ue.StaticMesh, ue.SkeletalMesh)):
                data = existing.get_editor_property("asset_import_data")
                require(
                    isinstance(data, (ue.FbxStaticMeshImportData, ue.FbxSkeletalMeshImportData)),
                    f"Unsupported import settings for {existing.get_path_name()}",
                )
                configure_import(data)
    ui.import_materials = False
    ui.import_textures = False
    task = ue.AssetImportTask()
    settings = {
        "filename": str(item["file"]),
        "destination_path": folder,
        "destination_name": item["name"],
        "options": ui,
        "automated": True,
        "save": False,
        "replace_existing": update,
        "replace_existing_settings": update,
        "factory": ue.FbxFactory(),
    }
    for key, value in settings.items():
        task.set_editor_property(key, value)
    ue.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    if target is not None:
        require(target in task.get_objects(), f"Reimport failed for {target.get_path_name()}")
        meshes = [target]
    else:
        meshes = [o for o in assets(folder) if isinstance(o, (ue.StaticMesh, ue.SkeletalMesh))]
    require(meshes, f"FBX produced no mesh in {folder}")
    if update and manifest["animation"]:
        # UE's atomic skeletal mesh reimport leaves the sibling AnimSequence unchanged.
        clips = [animation] if animation else [o for o in assets(folder) if isinstance(o, ue.AnimSequence)]
        require(len(clips) == 1 and len(meshes) == 1, "Expected one existing animation and skeletal mesh")
        clip = clips[0]
        ui.mesh_type_to_import = ue.FBXImportType.FBXIT_ANIMATION
        ui.original_import_type = ui.mesh_type_to_import
        ui.import_mesh = False
        ui.skeleton = meshes[0].skeleton
        ui.import_animations = True
        anim_data = clip.get_editor_property("asset_import_data")
        if isinstance(anim_data, ue.FbxAnimSequenceImportData):
            configure_import(anim_data)
        anim = ue.AssetImportTask()
        settings.update(
            destination_name=clip.get_name(),
            destination_path=clip.get_path_name().rsplit("/", 1)[0],
            factory=ue.FbxFactory(),
        )
        for key, value in settings.items():
            anim.set_editor_property(key, value)
        ue.AssetToolsHelpers.get_asset_tools().import_asset_tasks([anim])
        require(
            clip.get_path_name() in [o.get_path_name() for o in anim.get_objects()],
            f"Animation reimport failed for {clip.get_name()}",
        )
    return meshes


def assign_materials(item, manifest, meshes, folder, update):
    tools = ue.AssetToolsHelpers.get_asset_tools()
    maps = {t["name"]: t for t in manifest["textures"]}
    props = {
        "Base Color": ue.MaterialProperty.MP_BASE_COLOR,
        "Metallic": ue.MaterialProperty.MP_METALLIC,
        "Roughness": ue.MaterialProperty.MP_ROUGHNESS,
        "Normal": ue.MaterialProperty.MP_NORMAL,
        "Emission Color": ue.MaterialProperty.MP_EMISSIVE_COLOR,
        "Alpha": ue.MaterialProperty.MP_OPACITY_MASK,
    }
    built = {}
    for key, spec in manifest["materials"].items():
        name = "M_" + clean(key)
        require(name.casefold() not in built, f"Duplicate material name {name}")
        path = folder + "/" + name
        if update and library.does_asset_exist(path):
            mat = library.load_asset(path)
            require(isinstance(mat, ue.Material), f"Unexpected asset {path}")
            materials.delete_all_material_expressions(mat)
        else:
            mat = tools.create_asset(name, folder, ue.Material, ue.MaterialFactoryNew())
        require(mat, f"Failed to create {name}")
        built[name.casefold()] = mat
        for i, (channel, prop) in enumerate(props.items()):
            port = spec["inputs"].get(channel)
            if not port:
                continue
            route = port.get("texture")
            tex = maps[route["image"]] if route else None
            output = "A" if route and route["output"] == "Alpha" else ""
            require(not port["links"] or tex, f"{key}: bake unsupported node chain feeding {channel}")
            if channel == "Alpha" and not tex and port["value"] >= 1:
                continue
            if channel == "Alpha":
                mat.set_editor_property("blend_mode", ue.BlendMode.BLEND_MASKED)
            if tex:
                task = ue.AssetImportTask()
                for k, v in {
                    "factory": ue.TextureFactory(),
                    "filename": str(Path(item["source"]) / tex["file"]),
                    "destination_name": f"T_{clean(key)}_{clean(channel)}",
                    "destination_path": folder,
                    "automated": True,
                    "save": False,
                    "replace_existing": update,
                }.items():
                    task.set_editor_property(k, v)
                tools.import_asset_tasks([task])
                texture = next(o for o in task.get_objects() if isinstance(o, ue.Texture2D))
                normal = channel == "Normal"
                srgb = channel in ("Base Color", "Emission Color") and tex["color_space"] == "sRGB"
                texture.set_editor_property("srgb", srgb)
                if normal:
                    texture.set_editor_property(
                        "compression_settings", ue.TextureCompressionSettings.TC_NORMALMAP
                    )
                    texture.set_editor_property("flip_green_channel", True)
                node = materials.create_material_expression(
                    mat, ue.MaterialExpressionTextureSample, -500, i * 220
                )
                node.set_editor_property("texture", texture)
                sampler = ue.MaterialSamplerType
                node.set_editor_property(
                    "sampler_type",
                    sampler.SAMPLERTYPE_NORMAL
                    if normal
                    else sampler.SAMPLERTYPE_COLOR
                    if srgb
                    else sampler.SAMPLERTYPE_LINEAR_COLOR,
                )
            elif channel == "Base Color":
                node = materials.create_material_expression(
                    mat, ue.MaterialExpressionConstant3Vector, -500, i * 220
                )
                node.set_editor_property("constant", ue.LinearColor(*port["value"]))
            elif channel in ("Metallic", "Roughness", "Alpha"):
                node = materials.create_material_expression(mat, ue.MaterialExpressionConstant, -500, i * 220)
                node.set_editor_property("r", port["value"])
            else:
                continue
            require(
                materials.connect_material_property(node, output, prop), f"Cannot connect {key}/{channel}"
            )
        if item["skeletal"]:
            mat.set_editor_property("used_with_skeletal_mesh", True)
            if manifest["morphs"]:
                mat.set_editor_property("used_with_morph_targets", True)
        if item.get("nanite"):
            mat.set_editor_property("used_with_nanite", True)
        materials.recompile_material(mat)
    for mesh in meshes:
        static = isinstance(mesh, ue.StaticMesh)
        slots = mesh.static_materials if static else mesh.materials
        for i, slot in enumerate(slots):
            key = str(slot.material_slot_name)
            mat = built.get(("M_" + clean(key)).casefold())
            if mat:
                if static:
                    mesh.set_material(i, mat)
                else:
                    slot.material_interface = mat
                    slots[i] = slot
        if not static:
            mesh.set_editor_property("materials", slots)


def lods(manifest, meshes):
    subsystem = ue.get_default_object(ue.StaticMeshEditorSubsystem)
    helpers = []
    for name, node in sorted(manifest["objects"].items(), key=lambda row: row[1].get("level", 0)):
        level = node.get("level", 0)
        if not level:
            continue
        base = match(meshes, node["target"])
        src = match(meshes, name)
        require(subsystem.set_lod_from_static_mesh(base, level, src, 0, True) == level, f"LOD {name} failed")
        helpers.append(src)
    return helpers


def vec(v):
    return [v.x, v.y, v.z]


def observe(objects, manifest):
    report = {"assets": {}, "meshes": {}, "clips": {}, "materials": {}}
    for obj in objects:
        name = obj.get_name()
        report["assets"][obj.get_path_name()] = obj.get_class().get_name()
        if isinstance(obj, (ue.StaticMesh, ue.SkeletalMesh)):
            static = isinstance(obj, ue.StaticMesh)
            bounds = obj.get_bounds() if static else obj.get_imported_bounds()
            info = {
                "size": [2 * x for x in vec(bounds.box_extent)],
                "centre": vec(bounds.origin),
                "materials": [
                    s.material_interface.get_name() if s.material_interface else None
                    for s in (obj.static_materials if static else obj.materials)
                ],
            }
            report["meshes"][name] = info
            if static:
                info.update(
                    triangles=[obj.get_num_triangles(i) for i in range(obj.get_num_lods())],
                    hulls=ue.get_default_object(ue.StaticMeshEditorSubsystem).get_convex_collision_count(obj),
                    sockets={},
                )
                for key, node in manifest["objects"].items():
                    if node["role"] == "socket":
                        socket = obj.find_socket(key.removeprefix("SOCKET_"))
                        if socket:
                            info["sockets"][key] = vec(socket.get_editor_property("relative_location"))
            else:
                info.update(
                    bones=list(map(str, obj.skeleton.get_reference_pose().get_bone_names())),
                    morphs=list(map(str, obj.get_all_morph_target_names())),
                )
        elif isinstance(obj, ue.AnimSequence):
            length = obj.get_play_length()
            samples = []
            for t in (0, length / 2, length):
                pose = obj.get_anim_pose_at_time(t, ue.AnimPoseEvaluationOptions())
                bones = {}
                for bone in pose.get_bone_names():
                    x = pose.get_bone_pose(bone, ue.AnimPoseSpaces.WORLD)
                    bones[str(bone)] = {
                        "position": vec(x.translation),
                        "scale": vec(x.scale3d),
                        "rotation": vec(x.rotation) + [x.rotation.w],
                    }
                samples.append(
                    {
                        "bones": bones,
                        "curves": {str(c): pose.get_curve_weight(c) for c in pose.get_curve_names()},
                    }
                )
            report["clips"][name] = {
                "seconds": length,
                "intervals": ue.AnimationLibrary.get_num_frames(obj),
                "samples": samples,
            }
        elif isinstance(obj, ue.Material):
            channels = {}
            for key, prop in [
                ("Base Color", ue.MaterialProperty.MP_BASE_COLOR),
                ("Metallic", ue.MaterialProperty.MP_METALLIC),
                ("Roughness", ue.MaterialProperty.MP_ROUGHNESS),
                ("Normal", ue.MaterialProperty.MP_NORMAL),
                ("Alpha", ue.MaterialProperty.MP_OPACITY_MASK),
            ]:
                node = materials.get_material_property_input_node(obj, prop)
                if isinstance(node, ue.MaterialExpressionTextureSample):
                    channels[key] = node.get_editor_property("texture").get_name()
                    channels[key + "Output"] = str(
                        materials.get_material_property_input_node_output_name(obj, prop)
                    )
                elif isinstance(node, ue.MaterialExpressionConstant):
                    channels[key] = node.get_editor_property("r")
                elif isinstance(node, ue.MaterialExpressionConstant3Vector):
                    c = node.get_editor_property("constant")
                    channels[key] = [c.r, c.g, c.b]
            report["materials"][name] = channels
    return report


def check(manifest, report):
    meshes = report["meshes"]
    require(meshes, "No mesh was loaded")
    expected = {m["name"]: m for m in manifest["meshes"]}
    bones = {b for rig in manifest["rigs"].values() for b in rig}
    shapes = {s for node in manifest["objects"].values() for s in node["shapes"]}
    require(bones.issubset({b for m in meshes.values() for b in m.get("bones", [])}), "Missing bones")
    require(
        shapes.issubset({b for m in meshes.values() for b in m.get("morphs", [])}), "Missing morph targets"
    )
    for key, node in manifest["objects"].items():
        if node["role"] == "socket":
            require(any(key in m.get("sockets", {}) for m in meshes.values()), f"Missing socket {key}")
        if node["role"] != "mesh" or manifest["animation"] or manifest["rigs"] or shapes:
            continue
        base = (
            next(iter(meshes.values()))
            if len(meshes) == 1
            else next((v for k, v in meshes.items() if k.endswith("_" + clean(key))), None)
        )
        require(base, f"Missing static mesh {key}")
        variants = sorted(
            (n["level"], k)
            for k, n in manifest["objects"].items()
            if n.get("target") == key and n["role"] == "lod"
        )
        triangles = [expected[k]["triangles"] for k in [key] + [v[1] for v in variants]]
        require(
            (
                [base["nanite"]["base"]["triangles"]] + base["triangles"][1:]
                if base.get("nanite")
                else base["triangles"]
            )
            == triangles,
            f"{key}: triangle counts differ {base['triangles']} vs {triangles}",
        )
        hulls = sum(n.get("target") == key and k.startswith("UCX_") for k, n in manifest["objects"].items())
        require(base["hulls"] == hulls, f"{key}: convex hull count differs")
    if manifest["animation"]:
        require(report["clips"], "No animation imported")
        start, end = manifest["timeline"]
        for clip in report["clips"].values():
            require(abs(clip["seconds"] - (end - start) / manifest["fps"]) < 0.001, "Clip duration differs")
            for sample in clip["samples"]:
                scale = next(iter(sample["bones"].values()))["scale"]
                require(max(abs(v - 1) for v in scale) < 0.001, f"Non-unit root scale {scale}")
    for key, spec in manifest["materials"].items():
        name = "M_" + clean(key)
        require(any(name in m["materials"] for m in meshes.values()), f"Missing material binding {name}")
        actual = report["materials"][name]
        for channel in ("Base Color", "Metallic", "Roughness", "Normal", "Alpha"):
            port = spec["inputs"].get(channel)
            if not port:
                continue
            value = actual.get(channel)
            if port["links"]:
                require(isinstance(value, str), f"{key}: missing texture {channel}")
                expected_output = "A" if port["texture"]["output"] == "Alpha" else "RGB"
                require(
                    actual[channel + "Output"] == expected_output,
                    f"{key}: wrong texture channel for {channel}",
                )
            elif channel == "Alpha" and port["value"] >= 1:
                continue
            elif channel != "Normal":
                target = port["value"]
                if isinstance(target, list):
                    target = target[:3]
                else:
                    target = [target]
                    value = [value]
                require(
                    value and all(abs(a - b) < 0.0001 for a, b in zip(target, value)),
                    f"{key}: wrong {channel}",
                )


def turn(first, current):
    # Quaternion component order differs by DCC. Each dot product stays in its own basis.
    return math.degrees(2 * math.acos(min(1.0, abs(sum(a * b for a, b in zip(first, current))))))


def verify_motion(objects, expected):
    """Compare with sampled Blender points, independently of the FBX import response."""
    clips = [o for o in objects if isinstance(o, ue.AnimSequence)]
    require(len(clips) == 1, "Expected one animation per delivery")
    start = {}
    worst = {"positionCm": 0.0, "turnDegrees": 0.0, "curve": 0.0, "samples": len(expected)}
    for sample in expected:
        pose = clips[0].get_anim_pose_at_time(sample["seconds"], ue.AnimPoseEvaluationOptions())
        names = {str(b).casefold(): b for b in pose.get_bone_names()}
        curves = {str(c).casefold(): c for c in pose.get_curve_names()}
        for key, target in sample["bones"].items():
            bone = names.get(clean(key).casefold())
            require(bone is not None, f"Missing animated bone {key}")
            transform = pose.get_bone_pose(bone, ue.AnimPoseSpaces.WORLD)
            xyz = vec(transform.translation)
            q = vec(transform.rotation) + [transform.rotation.w]
            a, b = start.setdefault(key, (q, target["rotation"]))
            worst["positionCm"] = max(worst["positionCm"], math.dist(xyz, target["position"]))
            worst["turnDegrees"] = max(worst["turnDegrees"], abs(turn(a, q) - turn(b, target["rotation"])))
        for key, target in sample["curves"].items():
            curve = curves.get(clean(key).casefold())
            require(curve is not None, f"Missing morph curve {key}")
            worst["curve"] = max(worst["curve"], abs(pose.get_curve_weight(curve) - target))
        require(
            worst["positionCm"] <= 0.1 and worst["turnDegrees"] <= 0.2 and worst["curve"] <= 0.002,
            f"Motion differs at frame {sample['frame']} on {clips[0].get_name()}: {worst}",
        )
    return worst


def run(job, out):
    project = Path(ue.Paths.convert_relative_path_to_full(ue.Paths.get_project_file_path()))
    require(project.samefile(job["project"]), f"Wrong project {project}")
    for kind in ("FBX", "PNG", "JPG", "BMP", "EXR", "HDR", "TIFF", "TGA"):
        ue.SystemLibrary.execute_console_command(None, "Interchange.FeatureFlags.Import." + kind + " 0")
    report = {}
    pending = []
    staged = (
        json.loads((out / "stage.json").read_text(encoding="utf8")) if (out / "stage.json").exists() else {}
    )
    for item in job["items"]:
        name = item["name"]
        folder = job["destination"] + "/" + name
        manifest = json.loads((Path(item["source"]) / "manifest.json").read_text(encoding="utf8"))
        previous = assets(folder)
        old_paths = {o.get_path_name() for o in previous}
        if previous:
            for obj in previous:
                require(
                    library.get_metadata_tag(obj, tag) == folder, f"Unmanaged asset {obj.get_path_name()}"
                )
        mode = job["mode"]
        if mode == "read":
            require(previous, f"Missing assets at {folder}")
            objects = previous
            for obj in objects:
                digest = library.get_metadata_tag(obj, "BlenderSourceDigest")
                require(not digest or digest == item["fbxHash"], f"Source has changed for {folder}")
                if isinstance(obj, ue.StaticMesh) and nanite.enabled(obj):
                    require(item.get("nanite"), "Read Nanite assets with --nanite")
                    require(
                        library.get_metadata_tag(obj, "BlenderHighDigest") == (item.get("highHash") or ""),
                        "High-resolution package changed",
                    )
        else:
            require(not previous or mode == "update", f"Destination exists: {folder}")
            old = next((m for m in previous if nanite.enabled(m)), None)
            settings = nanite.editor().get_nanite_settings(old) if old else None
            if old and not item.get("nanite"):
                raise ValueError("Managed Nanite updates require --nanite")
            if old and nanite.available(old, "high") and not item.get("high"):
                raise ValueError("Supply --high-res for a managed dual-source update")
            meshes = import_fbx(item, manifest, folder, bool(previous))
            assign_materials(item, manifest, meshes, folder, bool(previous))
            helpers = lods(manifest, meshes)
            if item.get("nanite"):
                meshes = [m for m in meshes if m not in helpers]
                if len(meshes) != 1 or not isinstance(meshes[0], ue.StaticMesh):
                    raise ValueError("Expected one static mesh for Nanite")
                m = meshes[0]
                if item.get("high"):
                    _, hi = nanite.high_delivery(item)
                    nanite.set_high(m, hi / "asset.fbx")
                nanite.build(m, settings or nanite.editor().get_nanite_settings(m), item.get("fallback"))
            objects = [obj for obj in assets(folder) if obj not in helpers]
            if previous:
                require(
                    old_paths == {o.get_path_name() for o in objects},
                    f"Asset set changed in {folder}. Use a new destination",
                )
            for obj in objects:
                library.set_metadata_tag(obj, tag, folder)
                library.set_metadata_tag(obj, "BlenderSourceDigest", item["fbxHash"])
                if item.get("highHash"):
                    library.set_metadata_tag(obj, "BlenderHighDigest", item["highHash"])
            pending.extend(objects)
        result = observe(objects, manifest)
        if item.get("nanite"):
            m = next(o for o in objects if isinstance(o, ue.StaticMesh))
            info = nanite.inspect(m)
            if not info or bool(info["high"]) != bool(item.get("high")):
                raise ValueError("Unexpected Nanite source layout")
            if item.get("fallback") is not None:
                actual = nanite.editor().get_nanite_settings(m)
                require(
                    actual.fallback_target == ue.NaniteFallbackTarget.PERCENT_TRIANGLES
                    and abs(actual.fallback_percent_triangles * 100 - item["fallback"]) < 0.0001,
                    "Nanite fallback percentage differs from request",
                )
            result["meshes"][m.get_name()]["nanite"] = info
            nanite.check_layer(m, "base", manifest, item["source"])
            if item.get("high"):
                hi, folder_hi = nanite.high_delivery(item)
                nanite.check_layer(m, "high", hi, folder_hi)
        if manifest["animation"] and name in staged:
            result["motionErrors"] = verify_motion(objects, staged[name]["motion"])
        report[name] = result
        (out / "assets.json").write_text(json.dumps(report, indent=2), encoding="utf8")
        check(manifest, result)
        meshes = [m for m in objects if isinstance(m, (ue.StaticMesh, ue.SkeletalMesh))]
        if not item.get("nanite"):
            for key, expected in manifest["surfaces"].items():
                check_surface(meshes[0] if len(meshes) == 1 else match(meshes, key), expected, item["source"])
        if job.get("render"):
            import runpy

            renderer = runpy.run_path(str(Path(__file__).with_name("render.py")))
            renderer["render"](objects, out, name)
    if job["mode"] in ("apply", "update"):
        guard_save(project)
        require(
            library.save_loaded_assets(pending, False),
            "Failed saving assets. Inspect output folder for partial saves.",
        )
    (out / "complete.json").write_text(
        json.dumps({"project": str(project), "mode": job["mode"], "count": len(report)})
    )


if __name__ == "__main__":
    path = Path(os.environ["HARNESS_BLENDER_JOB"])
    try:
        run(json.loads(path.read_text(encoding="utf8")), path.parent)
    except Exception:
        (path.parent / "failure.txt").write_text(traceback.format_exc(), encoding="utf8")
        raise
