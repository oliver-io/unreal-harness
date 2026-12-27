"""Geometry checks and opt-in, non-destructive static mesh recipe helpers."""

import math
import re

import bmesh
import bpy


def uv_metrics(mesh, transform, scale):
    """Measure each UV layer. Shared triangle edges don't count as overlap."""
    positions = [transform @ vertex.co for vertex in mesh.vertices]
    layers = {}
    for layer in mesh.uv_layers:
        triangles = []
        area = surface = 0.0
        outside = collapsed = 0
        for tri in mesh.loop_triangles:
            points = [layer.uv[i].vector.copy() for i in tri.loops]
            a, b, c = points
            p, q, r = [positions[i] for i in tri.vertices]
            surface += (q - p).cross(r - p).length * 0.5 * scale**2
            size = abs((b - a).cross(c - a)) * 0.5
            area += size
            outside += int(any(v < -1e-6 or v > 1.000001 for pt in points for v in pt))
            if size <= 1e-12:
                collapsed += 1
                continue
            low, high = (tuple(fn(pt[i] for pt in points) for i in range(2)) for fn in (min, max))
            triangles.append((low, high, points, tri.polygon_index))
        layers[layer.name] = {
            "area": area,
            "surfaceMetresSquared": surface,
            "texelsPerMetreAt1024": 1024 * math.sqrt(area / surface) if surface else None,
            "outsideTriangles": outside,
            "collapsedTriangles": collapsed,
            "overlapExample": first_overlap(triangles),
        }
    return layers


def first_overlap(triangles):
    # Sweep one axis, then use separating axes to distinguish touching UV edges.
    active = []
    for low, high, points, face in sorted(triangles, key=lambda t: t[0][0]):
        active = [other for other in active if other[1][0] > low[0] + 1e-8]
        for lo, hi, pts, other_face in active:
            if hi[1] <= low[1] + 1e-8 or high[1] <= lo[1] + 1e-8:
                continue
            if intersect(points, pts):
                return [other_face, face]
        active.append((low, high, points, face))
    return None


def intersect(first, second):
    for tri in (first, second):
        for i, point in enumerate(tri):
            axis = (point - tri[i - 1]).orthogonal().normalized()
            a, b = ([p.dot(axis) for p in t] for t in (first, second))
            if min(max(a), max(b)) - max(min(a), min(b)) <= 1e-7:
                return False
    return True


def roles(objects, meshes, manifest):
    by_name = {m["name"]: m for m in meshes}
    errors = manifest["errors"]
    groups = {}
    for obj in objects:
        node = manifest["objects"][obj.name]
        node["role"] = obj.type.lower()
        if obj.type == "EMPTY" and obj.name.startswith("SOCKET_"):
            node["role"] = "socket"
        if obj.type != "MESH":
            continue
        name = obj.name
        collision = re.fullmatch(r"(UCX|UBX|USP|UCP)_(.+)", name)
        lod = re.fullmatch(r"(.+)_LOD(\d+)", name)
        if collision:
            base = collision[2]
            if base not in by_name:
                base = re.sub(r"_\d+$", "", base)
            node.update(role="collision", target=base)
            if base not in by_name:
                errors.append(f"{name}: missing collision owner {base}")
            if by_name[name]["non_manifold_edges"]:
                errors.append(f"{name}: collision must be closed")
            if collision[1] == "UCX" and not by_name[name]["convex"]:
                errors.append(f"{name}: expected convex collision")
        if lod:
            node.update(role="lod", target=lod[1], level=int(lod[2]))
            groups.setdefault(lod[1], {})[int(lod[2])] = name
    for base, group in groups.items():
        if base in by_name:
            group.setdefault(0, base)
        if sorted(group) != list(range(len(group))):
            errors.append(f"{base}: expected consecutive levels starting at 0")
        for level in sorted(group):
            if level - 1 not in group:
                continue
            m, prior = by_name[group[level]], by_name[group[level - 1]]
            if m["triangles"] >= prior["triangles"]:
                errors.append(f"{m['name']}: LOD triangle count must decrease")
            if math.dist(m["origin"], prior["origin"]) * manifest["metresPerUnit"] > 0.0001:
                errors.append(f"{m['name']}: LOD pivot differs")


def static_variants(obj, ratios=(), collision=False):
    """Call from an edit recipe. Produce separate named, editable objects at the original pivot."""
    if obj.type != "MESH" or obj.find_armature() or obj.data.shape_keys or obj.animation_data:
        raise ValueError("Expected a static mesh")
    if not all(0 < r < 1 for r in ratios) or list(ratios) != sorted(set(ratios), reverse=True):
        raise ValueError("Supply strictly decreasing LOD ratios between zero and one")
    graph = bpy.context.evaluated_depsgraph_get()

    def duplicate(name):
        if name in bpy.data.objects:
            raise ValueError(f"Object already exists: {name}")
        mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(graph), depsgraph=graph)
        result = bpy.data.objects.new(name, mesh)
        obj.users_collection[0].objects.link(result)
        result.parent = obj.parent
        result.matrix_world = obj.matrix_world.copy()
        return result

    generated = []
    if collision:
        hull = duplicate(f"UCX_{obj.name}_00")
        bm = bmesh.new()
        try:
            bm.from_mesh(hull.data)
            points = [v.co.copy() for v in bm.verts]
            bm.clear()
            verts = [bm.verts.new(p) for p in points]
            bmesh.ops.convex_hull(bm, input=verts)
            unused = [v for v in bm.verts if not v.link_faces]
            bmesh.ops.delete(bm, geom=unused, context="VERTS")
            if not bm.faces or not all(e.is_manifold for e in bm.edges):
                raise ValueError("Convex hull requires a three-dimensional mesh")
            bm.to_mesh(hull.data)
        finally:
            bm.free()
        hull.data.materials.clear()
        hull.display_type = "WIRE"
        generated.append(hull)
    for level, ratio in enumerate(ratios, 1):
        lod = duplicate(f"{obj.name}_LOD{level}")
        modifier = lod.modifiers.new("Reduction", "DECIMATE")
        modifier.ratio = ratio
        modifier.use_collapse_triangulate = True
        generated.append(lod)
    return generated
