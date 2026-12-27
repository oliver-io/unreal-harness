"""Unreal side of a single mesh round trip. Never reconstruct assets from FBX metadata."""

import hashlib
import json
import os
import sys
import traceback
from pathlib import Path

import unreal as u

sys.path.insert(0, str(Path(__file__).parent))
import nanite
from engine import guard_save, import_fbx, library, require, vec, verify_motion
from surface import check_surface


def path(obj):
    return obj.get_path_name().split(".")[0] if obj else None


def xf(t):
    return {"p": vec(t.translation), "q": vec(t.rotation) + [t.rotation.w], "s": vec(t.scale3d)}


def socket_data(s, static):
    prop = s.get_editor_property
    data = {
        "name": str(prop("socket_name")),
        "owner": "mesh",
        "bone": None,
        "p": vec(prop("relative_location")),
        "s": vec(prop("relative_scale")),
    }
    q = prop("relative_rotation").quaternion()
    data["q"] = vec(q) + [q.w]
    if not static:
        data.update(
            owner="skeleton" if isinstance(s.get_outer(), u.Skeleton) else "mesh",
            bone=str(s.bone_name),
            always=s.force_always_animated,
        )
    else:
        data["tag"] = str(prop("tag"))
    return data


def snapshot(mesh):
    static = isinstance(mesh, u.StaticMesh)
    slots = mesh.static_materials if static else mesh.materials
    b = mesh.get_bounds() if static else mesh.get_imported_bounds()
    info = {
        "static": static,
        "centre": vec(b.origin),
        "extent": vec(b.box_extent),
        "materials": [[str(s.material_slot_name), path(s.material_interface)] for s in slots],
    }
    if static:
        comp = u.StaticMeshComponent()
        comp.set_static_mesh(mesh)
        sockets = [mesh.find_socket(n) for n in comp.get_all_socket_names()]
        body = mesh.get_editor_property("body_setup")
        info.update(
            nanite=nanite.inspect(mesh),
            lods=[mesh.get_num_triangles(i) for i in range(mesh.get_num_lods())],
            collision=body.get_editor_property("agg_geom").export_text() if body else None,
            trace=str(body.get_editor_property("collision_trace_flag")) if body else None,
        )
    else:
        sockets = [mesh.get_socket_by_index(i) for i in range(mesh.num_sockets())]
        mod = u.SkeletonModifier()
        require(mod.set_skeletal_mesh(mesh), "Cannot inspect mesh bind pose")
        info.update(
            skeleton=path(mesh.skeleton),
            physics=path(mesh.physics_asset),
            bones={
                str(n): dict(parent=str(mod.get_parent_name(n)), **xf(mod.get_bone_transform(n, True)))
                for n in mod.get_all_bone_names()
            },
            morphs=sorted(map(str, mesh.get_all_morph_target_names())),
            lods=u.get_default_object(u.SkeletalMeshEditorSubsystem).get_lod_count(mesh),
        )
    info["sockets"] = sorted([socket_data(s, static) for s in sockets], key=lambda s: (s["owner"], s["name"]))
    return info


def export(obj, file, source=False):
    opt = u.FbxExportOption()
    opt.set_editor_properties(
        {
            "export_source_mesh": source,
            "level_of_detail": False,
            "collision": False,
            "export_preview_mesh": True,
            "export_morph_targets": True,
            "force_front_x_axis": False,
            "vertex_color": True,
        }
    )
    task = u.AssetExportTask()
    task.set_editor_properties(
        {
            "object": obj,
            "filename": str(file),
            "automated": True,
            "prompt": False,
            "options": opt,
            "replace_identical": False,
        }
    )
    require(u.Exporter.run_asset_export_task(task) and file.stat().st_size, "FBX export failed")


def package_file(pkg):
    require(pkg.startswith("/Game/"), "Expected project package: " + pkg)
    return Path(u.Paths.convert_relative_path_to_full(u.Paths.project_content_dir())) / (pkg[6:] + ".uasset")


def digest(pkg):
    with package_file(pkg).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main(j, out):
    require(
        Path(u.Paths.convert_relative_path_to_full(u.Paths.get_project_file_path())).samefile(j["project"]),
        "Wrong project",
    )
    src = u.load_asset(j["asset"])
    require(
        isinstance(src, (u.StaticMesh, u.SkeletalMesh)) and path(src) == j["asset"],
        "Expected a canonical mesh path",
    )
    clip = u.load_asset(j["clip"]) if j.get("clip") else None
    if j.get("clip"):
        require(
            isinstance(clip, u.AnimSequence)
            and isinstance(src, u.SkeletalMesh)
            and clip.get_editor_property("skeleton") == src.skeleton,
            "Clip requires matching skeleton",
        )
    if j["mode"] == "checkout":
        if j.get("render"):
            from render import render

            render([src] + ([clip] if clip else []), out, "original")
        if j.get("layer") and not nanite.enabled(src):
            raise ValueError("--layer requires a Nanite static mesh")
        state = snapshot(src)
        info = state.get("nanite")
        if info:
            state["layer"] = nanite.choose(info, j.get("layer"))
        state.update(
            asset=path(src),
            digests={p: digest(p) for p in (path(src), path(clip), state.get("skeleton")) if p},
        )
        if clip:
            state.update(
                clip=path(clip),
                seconds=clip.get_play_length(),
                frames=u.AnimationLibrary.get_num_frames(clip),
            )
            clip.set_preview_skeletal_mesh(src)
        if info:
            export(src, out / "fallback.fbx")
            if state["layer"] == "base" and info["high"]:
                # Exporter prefers HiRes when enabled. Switch off only in this disposable process.
                flags = nanite.editor().get_nanite_settings(src)
                flags.enabled = False
                nanite.editor().set_nanite_settings(src, flags, False)
        export(clip or src, out / "source.fbx", bool(info))
        (out / "source.json").write_text(json.dumps(state, indent=2), encoding="utf8")
    else:
        restore(j, out, src, clip)
    (out / "complete.json").write_text(json.dumps(j["mode"]))


def duplicate(obj, target):
    folder, name = target.rsplit("/", 1)
    require(
        not package_file(target).exists() and not library.does_asset_exist(target),
        "Destination exists: " + target,
    )
    copy = u.AssetToolsHelpers.get_asset_tools().duplicate_asset(name, folder, obj)
    require(copy and path(copy) == target, "Duplication failed: " + target)
    return copy


def compare(before, after):
    import math

    for key in ["static", "materials", "sockets", "collision", "trace", "physics", "skeleton", "morphs"]:
        require(before.get(key) == after.get(key), "Changed " + key)
    if before["static"]:
        require(before["lods"][1:] == after["lods"][1:], "Secondary LODs changed")
    else:
        require(before["lods"] == after["lods"], "LOD count changed")
        require(before["bones"].keys() == after["bones"].keys(), "Bone set changed")
        for name, a in before["bones"].items():
            b = after["bones"][name]
            require(
                a["parent"] == b["parent"]
                and math.dist(a["p"], b["p"]) < 0.01
                and math.dist(a["s"], b["s"]) < 0.0001
                and abs(sum(x * y for x, y in zip(a["q"], b["q"]))) > 0.999999,
                "Bind pose differs: " + name,
            )


def new_rig(src, folder, item, manifest, state):
    from engine import assets

    require(folder != "/Game" and not assets(folder), "Use an empty folder for the new rig")
    meshes = import_fbx(item, manifest, folder, False)
    require(len(meshes) == 1 and meshes[0].get_name() == item["name"], "Unexpected rig name")
    mesh = meshes[0]
    objects = assets(folder)
    require(
        {type(o) for o in objects} <= {u.SkeletalMesh, u.Skeleton, u.AnimSequence},
        "Unexpected extra assets",
    )
    slots = mesh.materials
    require(len(slots) == len(src.static_materials), "Material slots changed")
    for i, old in enumerate(src.static_materials):
        s = slots[i]
        s.material_interface = old.material_interface
        s.material_slot_name = old.material_slot_name
        slots[i] = s
    mesh.set_editor_property("materials", slots)
    mod = u.SkeletonModifier()
    require(mod.set_skeletal_mesh(mesh), "Cannot read new rig")
    bone = mod.get_all_bone_names()[0]
    root = mod.get_bone_transform(bone, True)
    for ref in state["sockets"]:
        old = src.find_socket(ref["name"])
        socket = u.SkeletalMeshSocket(outer=mesh)
        mesh.add_socket(socket, False)
        socket.set_socket_parent(mesh, bone)
        if str(socket.socket_name) != ref["name"]:
            require(mesh.rename_socket(socket.socket_name, ref["name"]), "Socket name conflict")
        world = u.Transform(
            location=old.get_editor_property("relative_location"),
            rotation=old.get_editor_property("relative_rotation"),
            scale=old.get_editor_property("relative_scale"),
        )
        socket.set_socket_local_transform(u.MathLibrary.make_relative_transform(world, root))
        actual = socket.get_socket_local_transform() * root
        require(actual.equals(world), "Converted socket shifted: " + ref["name"])
    return mesh, objects


def restore(j, out, src, clip):
    state = json.loads((Path(j["origin"]) / "source.json").read_text(encoding="utf8"))
    item = j["items"][0]
    target = j["target"]
    inplace = target == path(src)
    animpath = (path(clip) if inplace else target + "_Anim") if clip else None
    require(state["asset"] == path(src) and state.get("clip") == path(clip), "Origin mismatch")
    if j["mode"] == "reload":
        saved = u.load_asset(target)
        after = snapshot(saved)
        delivery = json.loads((Path(item["source"]) / "manifest.json").read_text(encoding="utf8"))
        if state.get("nanite"):
            nanite.check_layer(saved, state["layer"], delivery, item["source"])
        else:
            check_surface(saved, next(iter(delivery["surfaces"].values())), item["source"])
        report = json.loads((out.parent / "comparison.json").read_text(encoding="utf8"))
        compare(report["after"], after)
        require(report["after"] == after, "Saved mesh differs from preview")
        if report["animation"]:
            verify_motion([u.load_asset(report["animation"])], report["motion"])
        return
    for pkg, sha in state["digests"].items():
        require(digest(pkg) == sha, "Source changed since checkout: " + pkg)
    manifest = json.loads((Path(item["source"]) / "manifest.json").read_text(encoding="utf8"))
    info = state.get("nanite")
    if bool(info) != nanite.enabled(src):
        raise ValueError("Nanite source layout changed. Check out again")
    convert = j.get("newRig")
    if info and convert:
        raise ValueError("Nanite static sources cannot be converted to skeletal meshes in place")
    if convert:
        require(
            state["static"] and item["skeletal"] and not inplace and manifest["rigs"],
            "New rigs need a static source, armature and distinct target",
        )
    else:
        require(bool(clip) == manifest["animation"], "Checkout with a clip to edit animation")
        require(item["skeletal"] != state["static"], "Mesh type changed")
    require(len(manifest["meshes"]) == 1, "Expected one mesh")
    u.SystemLibrary.execute_console_command(None, "Interchange.FeatureFlags.Import.FBX 0")
    folder = target.rsplit("/", 1)[0]
    if j.get("render"):
        from render import render

        render([src] + ([clip] if clip else []), out, "original")
    if convert:
        mesh, objects = new_rig(src, folder, item, manifest, state)
        animpath = next((path(o) for o in objects if isinstance(o, u.AnimSequence)), None)
        require(bool(animpath) == manifest["animation"], "New animation missing")
    else:
        mesh = src if inplace else duplicate(src, target)
        anim = clip if inplace or not clip else duplicate(clip, animpath)
        objects = [mesh] + ([anim] if anim else [])
        # FBX reimport removes bSocketCreatedAtImport sockets absent in the new file.
        kept = [mesh.find_socket(s["name"]) for s in state["sockets"]] if state["static"] else []
        native = []
        if not state["static"]:
            native = [
                s
                for s in (mesh.get_socket_by_index(i) for i in range(mesh.num_sockets()))
                if s.get_outer() == mesh
            ]
        if native:
            # UE 5.7 RestoreExistingSkelMeshData appends existing sockets to
            # the retained array. Temporarily detach only the mesh-owned list.
            # Sockets is a protected UPROPERTY. SETNOPEC targets one fully
            # qualified instance in our isolated commandlet (Obj.cpp, PerformSetCommand).
            import re

            name = mesh.get_path_name()
            require(
                len(name) < 255 and re.fullmatch(r"/Game/[A-Za-z0-9_/]+[.][A-Za-z0-9_]+", name),
                "Invalid mesh path",
            )
            count = mesh.num_sockets()
            u.SystemLibrary.execute_console_command(None, "SETNOPEC " + name + " Sockets ()")
            require(mesh.num_sockets() == count - len(native), "Could not isolate mesh sockets")
        settings = nanite.editor().get_nanite_settings(mesh) if info else None
        if info and state["layer"] == "high":
            nanite.set_high(mesh, item["file"])
        else:
            import_fbx(item, manifest, folder, True, mesh, anim)
        if info:
            nanite.build(mesh, settings)
        for socket in native:
            mesh.add_socket(socket, False)
        for socket in kept:
            if not mesh.find_socket(socket.get_editor_property("socket_name")):
                mesh.add_socket(socket)
    report = {"before": state, "after": snapshot(mesh), "target": target, "animation": animpath}
    (out / "comparison.json").write_text(json.dumps(report, indent=2), encoding="utf8")
    if info:
        nanite.compare(info, report["after"]["nanite"], state["layer"])
        nanite.check_layer(mesh, state["layer"], manifest, item["source"])
    else:
        check_surface(mesh, next(iter(manifest["surfaces"].values())), item["source"])
    if state["static"] and not convert and not info:
        require(
            report["after"]["lods"][0] == manifest["meshes"][0]["triangles"],
            "Triangle count changed on import",
        )
    if convert:
        require(state["materials"] == report["after"]["materials"], "Converted material slots differ")
    else:
        compare(state, report["after"])
    if animpath:
        report["motion"] = json.loads((out / "stage.json").read_text(encoding="utf8"))[item["name"]]["motion"]
        report["errors"] = verify_motion(objects, report["motion"])
    (out / "comparison.json").write_text(json.dumps(report, indent=2), encoding="utf8")
    if j.get("render"):
        from render import render

        render(objects, out, "returned")
    if j.get("write"):
        import shutil

        for pkg, sha in state["digests"].items():
            require(digest(pkg) == sha, "Package changed during import: " + pkg)
        if inplace:
            for obj in objects:
                original = package_file(path(obj))
                backup = out / "backup" / path(obj)[6:]
                backup.parent.mkdir(parents=True, exist_ok=True)
                for part in original.parent.glob(original.stem + ".*"):
                    shutil.copy2(part, backup.with_name(part.name))
        guard_save(j["project"])
        require(library.save_loaded_assets(objects, False), "Save failed. Check for partial writes.")


job = Path(os.environ["HARNESS_BLENDER_JOB"])
try:
    main(json.loads(job.read_text(encoding="utf8")), job.parent)
except Exception:
    (job.parent / "failure.txt").write_text(traceback.format_exc(), encoding="utf8")
    raise
