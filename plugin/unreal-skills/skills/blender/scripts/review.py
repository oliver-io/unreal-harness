"""Studio diagnostics. All geometry and shading live in the temporary review scene."""

import math

import bpy
from mathutils import Vector


def views(job):
    choices = {
        "front": (0, -1, 0),
        "right": (1, 0, 0),
        "top": (0, 0, 1),
        "three_quarter": (3, -5, 3),
        "left": (-1, 0, 0),
        "back": (0, 1, 0),
        "bottom": (0, 0, -1),
    }
    steps = job.get("turntable")
    if steps:
        return {
            f"orbit_{i:04d}": (math.sin(i * math.tau / steps), -math.cos(i * math.tau / steps), 0.42)
            for i in range(steps)
        }
    if job.get("camera"):
        direction = tuple(map(float, job["camera"].split(",")))
        if len(direction) != 3 or not all(map(math.isfinite, direction)) or not Vector(direction).length:
            raise ValueError("Supply a non-zero camera direction x,y,z")
        choices["custom"] = direction
    names = job.get(
        "views",
        "custom"
        if "custom" in choices
        else "three_quarter"
        if job.get("video")
        else "front,right,top,three_quarter",
    ).split(",")
    return {n: choices[n] for n in names}


def lines(review, segments, radius, color):
    if not segments:
        return []
    data = bpy.data.curves.new("Diagnostic", "CURVE")
    data.dimensions = "3D"
    data.bevel_depth = radius
    data.bevel_resolution = 0
    for start, end in segments:
        spline = data.splines.new("POLY")
        spline.points.add(1)
        spline.points[0].co = (*start, 1)
        spline.points[1].co = (*end, 1)
    mat = bpy.data.materials.new("Guide")
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    shader = nodes.new("ShaderNodeEmission")
    shader.inputs[0].default_value = (*color, 1)
    mat.node_tree.links.new(shader.outputs[0], nodes["Material Output"].inputs[0])
    data.materials.append(mat)
    obj = bpy.data.objects.new("Guide", data)
    review.collection.objects.link(obj)
    return [obj]


def guides(review, graph, copies, rigs, job, span):
    modes = set(job["overlays"].split(",")) if job.get("overlays") else set()
    if modes - {"normals", "bones", "collision"}:
        raise ValueError("Expected normals,bones,collision overlays")
    wires, normals, collision, bones = [], [], [], []
    for snap in copies:
        mesh = snap.data
        world = snap.matrix_world
        hull = snap["original"].startswith(("UCX_", "UBX_", "USP_", "UCP_"))
        if job.get("wire") or ("collision" in modes and hull):
            target = collision if hull and "collision" in modes else wires
            target.extend(tuple(world @ mesh.vertices[i].co for i in e.vertices) for e in mesh.edges)
        if "normals" in modes:
            normal = world.to_3x3().inverted_safe().transposed()
            for face in mesh.polygons:
                origin = world @ face.center
                normals.append((origin, origin + (normal @ face.normal).normalized() * span * 0.025))
        if ("collision" in modes and hull) or "bones" in modes:
            snap.hide_render = True
            if "bones" in modes and not job.get("wire"):
                wires.extend(tuple(world @ mesh.vertices[i].co for i in e.vertices) for e in mesh.edges)
    if "bones" in modes:
        if not rigs:
            raise ValueError("No armature to overlay")
        for rig in rigs:
            ev = rig.evaluated_get(graph)
            bones.extend((ev.matrix_world @ b.head, ev.matrix_world @ b.tail) for b in ev.pose.bones)
    if "collision" in modes and not collision:
        raise ValueError("No named collision meshes in selection")
    return (
        lines(review, wires, span * 0.00055, (0.02, 0.12, 0.19))
        + lines(review, normals, span * 0.0007, (0, 0.8, 1))
        + lines(review, collision, span * 0.002, (1, 0.24, 0.01))
        + lines(review, bones, span * 0.006, (1, 0.6, 0.02))
    )


def release(guides):
    for guide in guides:
        data = guide.data
        mat = data.materials[0]
        bpy.data.objects.remove(guide, do_unlink=True)
        bpy.data.curves.remove(data)
        bpy.data.materials.remove(mat)
