"""Nanite authoring for static meshes. Never treat render LOD0 as an editable source."""

import hashlib
import json
import struct
from pathlib import Path

import unreal as u
from surface import check_surface

api = u.GeometryScript_AssetUtils
types = u.GeometryScriptLODType
layers = {"base": types.SOURCE_MODEL, "high": types.HI_RES_SOURCE_MODEL, "fallback": types.RENDER_DATA}


def editor():
    return u.get_default_object(u.StaticMeshEditorSubsystem)


def enabled(mesh):
    return isinstance(mesh, u.StaticMesh) and mesh.get_editor_property("nanite_settings").enabled


def available(mesh, layer):
    return api.get_num_static_mesh_lods_of_type(mesh, layers[layer]) > 0


def geometry(mesh, layer):
    lod = u.GeometryScriptMeshReadLOD()
    lod.lod_type = layers[layer]
    opt = u.GeometryScriptCopyMeshFromAssetOptions()
    opt.apply_build_settings = False
    opt.use_build_scale = False
    dm, result = api.copy_mesh_from_static_mesh(mesh, u.DynamicMesh(), opt, lod)
    if result != u.GeometryScriptOutcomePins.SUCCESS or not dm.get_triangle_count():
        raise ValueError(f"{mesh.get_name()}: missing {layer} geometry")
    return dm


def summary(mesh, layer):
    dm = geometry(mesh, layer)
    box = dm.get_mesh_bounding_box()
    # Stream triangle positions to avoid another full-size copy of a dense mesh.
    digest = hashlib.sha256()
    pack = struct.Struct("<9f").pack
    for i in range(dm.get_triangle_count()):
        ok, a, b, c = dm.get_triangle_positions(i)
        if not ok:
            raise ValueError(f"Unreadable {layer} triangle {i}")
        digest.update(pack(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z))
    return {
        "triangles": dm.get_triangle_count(),
        "geometry": digest.hexdigest(),
        "min": [box.min.x, box.min.y, box.min.z],
        "max": [box.max.x, box.max.y, box.max.z],
    }


def inspect(mesh):
    if not enabled(mesh):
        return None
    settings = editor().get_nanite_settings(mesh).export_text()
    high = available(mesh, "high")
    if not high and editor().get_nanite_source_filename(mesh):
        raise ValueError("High-resolution source path exists but geometry is missing")
    if "Parts=((" in settings or "Nodes=((" in settings:
        raise ValueError("Nanite assemblies require part-aware editing")
    result = {
        "settings": settings,
        "base": summary(mesh, "base"),
        "high": summary(mesh, "high") if high else None,
        "fallback": summary(mesh, "fallback"),
    }
    if result["fallback"]["triangles"] != mesh.get_num_triangles(0):
        raise ValueError("Fallback render data disagrees with LOD0")
    return result


def choose(info, requested):
    selected = requested or ("high" if info and info["high"] else "base")
    if selected == "high" and not (info and info["high"]):
        raise ValueError("No separate high-resolution source")
    return selected


def check_layer(mesh, layer, manifest, folder):
    dm = geometry(mesh, layer)
    meshes = [m for m in manifest["meshes"] if manifest["objects"][m["name"]]["role"] == "mesh"]
    if len(meshes) != 1 or dm.get_triangle_count() != meshes[0]["triangles"]:
        raise ValueError(f"{layer} source triangle count differs from delivery")
    check_surface(mesh, manifest["surfaces"][meshes[0]["name"]], folder, dm)


def set_high(mesh, fbx):
    if not editor().import_nanite_hi_res_mesh(mesh, str(fbx), False) or not available(mesh, "high"):
        raise ValueError("Unreal failed to import the high-resolution geometry")


def build(mesh, settings, percent=None):
    settings.enabled = True
    if percent is not None:
        settings.fallback_target = u.NaniteFallbackTarget.PERCENT_TRIANGLES
        settings.fallback_percent_triangles = percent / 100
    editor().set_nanite_settings(mesh, settings, True)
    if not enabled(mesh):
        raise ValueError("Nanite build failed")


def high_delivery(item):
    folder = Path(item["high"])
    file = folder / "asset.fbx"
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf8"))
    with file.open("rb") as stream:
        if (
            hashlib.file_digest(stream, "sha256").hexdigest() != item["highHash"]
            or item["highHash"] != manifest["fbx"]["sha256"]
        ):
            raise ValueError("High-resolution FBX changed")
    return manifest, folder


def compare(before, after, selected):
    if not before or not after or before["settings"] != after["settings"]:
        raise ValueError("Nanite settings changed")
    other = "base" if selected == "high" else "high"
    if before[other] != after[other]:
        raise ValueError(f"Unselected {other} geometry changed")
    if before["high"] and selected == "high" and before["fallback"] != after["fallback"]:
        raise ValueError("Authored fallback changed during high-resolution edit")
