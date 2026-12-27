"""Compare Blender reference points with UE source geometry independent of FBX vertex splitting."""

import hashlib
import math
import re
import struct
from pathlib import Path

import unreal as u


def check_surface(mesh, expected, folder, source=None):
    static = isinstance(mesh, u.StaticMesh)
    if source is not None:
        box = source.get_mesh_bounding_box()
        centre = (box.min + box.max) * 0.5
        extent = (box.max - box.min) * 0.5
    else:
        bounds = mesh.get_bounds() if static else mesh.get_imported_bounds()
        centre, extent = bounds.origin, bounds.box_extent
    for key, v in [("centre", centre), ("extent", extent)]:
        if math.dist(expected[key], (v.x, v.y, v.z)) > 0.05:
            raise ValueError(f"{mesh.get_name()}: {key} differs from Blender: {v} vs {expected[key]}")
    if not expected["blocks"]:
        return
    dm = source
    if dm is None:
        lod = u.GeometryScriptMeshReadLOD()
        lod.lod_type = u.GeometryScriptLODType.SOURCE_MODEL
        opt = u.GeometryScriptCopyMeshFromAssetOptions()
        opt.apply_build_settings = False
        api = u.GeometryScript_AssetUtils
        read = api.copy_mesh_from_static_mesh if static else api.copy_mesh_from_skeletal_mesh
        dm, outcome = read(mesh, u.DynamicMesh(), opt, lod)
        if outcome != u.GeometryScriptOutcomePins.SUCCESS:
            raise ValueError("Could not read UE mesh surface")

    def cell(p):
        return tuple(round(c * 100) for c in p)

    # UE 5.7 skeletal source wedges store linear bytes (SkeletalMeshLODImporterData.cpp).
    # GeometryScript encodes the mesh-description value to sRGB on read for both mesh types.
    def rgb(x):
        if static:
            return x
        return x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4

    grid = {}
    for i in range(dm.get_triangle_count()):
        valid, *points = dm.get_triangle_positions(i)
        if not valid:
            raise ValueError("Invalid triangle in UE mesh")
        _, *normals, has_n = dm.get_triangle_normals(i)
        _, *colors, has_c = dm.get_triangle_vertex_colors(i)
        for p, n, c in zip(points, normals, colors):
            pos = (p.x, p.y, p.z)
            grid.setdefault(cell(pos), set()).add(
                (
                    pos,
                    (n.x, n.y, n.z) if has_n else None,
                    (rgb(c.r), rgb(c.g), rgb(c.b), c.a) if has_c else None,
                )
            )
    for block in expected["blocks"]:
        name = block["file"]
        if not re.fullmatch(r"surface_\d+_\d+\.bin", name):
            raise ValueError("Bad reference path")
        raw = (Path(folder) / name).read_bytes()
        if not raw or hashlib.sha256(raw).hexdigest() != block["sha256"]:
            raise ValueError("Surface reference modified: " + name)
        for sample in struct.iter_unpack("<10f", raw):

            def matches(key, sample=sample, block=block):
                for p, n, c in grid.get(key, ()):
                    if math.dist(p, sample[:3]) > 0.01:
                        continue
                    if block["normals"] and (not n or math.dist(n, sample[3:6]) > 0.005):
                        continue
                    if block["colors"] and (not c or max(abs(a - b) for a, b in zip(c, sample[6:])) > 0.006):
                        continue
                    return True
                return False

            x, y, z = cell(sample[:3])
            if not matches((x, y, z)) and not any(
                matches((a, b, c))
                for a in range(x - 1, x + 2)
                for b in range(y - 1, y + 2)
                for c in range(z - 1, z + 2)
            ):
                raise ValueError(
                    f"{mesh.get_name()}: missing corner, normal or vertex colour at {sample[:3]}: {sample[3:]} vs {list(grid.get((x, y, z), ()))[:3]}"
                )
