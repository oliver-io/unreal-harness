"""Small rigged prop for the Blender workflow's round-trip test. Metres, front -Y."""
import math

import bpy

scene = bpy.context.scene
scene.unit_settings.system = 'METRIC'
scene.frame_start, scene.frame_end = 1, 25
scene.render.fps = 24


def material(name, colour, metal=0.):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*colour, 1)
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Roughness"].default_value = .45
    mat.diffuse_color = (*colour, 1)
    return mat


oak = material("Oak", (.26, .091, .027))
walnut = material("Walnut", (.16, .043, .012))
iron = material("Forged iron", (.052, .059, .074), .78)
brass = material("Brass", (.62, .32, .075), .76)
bones = bpy.data.armatures.new("Hinge")
rig = bpy.data.objects.new("Coffer", bones)
scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode='EDIT')
root = bones.edit_bones.new("base")
root.head, root.tail = (0, 0, 0), (0, 0, .3)
lid = bones.edit_bones.new("lid")
lid.head, lid.tail = (0, .25, .4), (0, -.25, .4)
lid.parent = root
bpy.ops.object.mode_set(mode='OBJECT')


def part(name, pos, dims, mat, moving=False, stud=False):
    if stud:
        bpy.ops.mesh.primitive_uv_sphere_add(segments=12, ring_count=6, location=pos)
    else:
        bpy.ops.mesh.primitive_cube_add(size=1, location=pos)
    obj = bpy.context.object
    obj.name = name
    obj.dimensions = dims
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    obj.data.materials.append(mat)
    if not stud:
        bevel = obj.modifiers.new("Rounded edges", 'BEVEL')
        bevel.width = min(.006, min(dims) * .22)
        bevel.segments = 2
    group = obj.vertex_groups.new(name="lid" if moving else "base")
    group.add(list(range(len(obj.data.vertices))), 1., 'REPLACE')
    obj.parent = rig
    obj.modifiers.new("Skin", 'ARMATURE').object = rig


part("Floor", (0, 0, .02), (.9, .5, .04), walnut)
for side in (-1, 1):
    part("End", (side*.429, 0, .22), (.042, .42, .36), oak)
    for i in range(3):
        part("Board", (0, side*.23, .1+i*.12), (.9, .04, .119), oak if i != 1 else walnut)
    for x in (-.327, .327):
        part("Strap", (x, side*.259, .2), (.065, .018, .4), iron)
        for z in (.055, .345, .459):
            part("Rivet", (x, side*.269, z), (.027, .016, .027), brass, z > .4, True)
for i in range(5):
    part("Cover", (0, (i-2)*.10, .451), (.9, .099, .098), walnut if i % 2 else oak, True)
for x in (-.327, .327):
    part("Band", (x, 0, .509), (.065, .51, .018), iron, True)
    for y in (-.259, .259):
        part("BandEnd", (x, y, .459), (.065, .018, .118), iron, True)
part("Plate", (0, -.264, .33), (.138, .028, .13), iron)
part("Clasp", (0, -.285, .386), (.063, .018, .192), brass, True)
part("Button", (0, -.302, .33), (.038, .025, .038), iron, True, True)

hinge = rig.pose.bones["lid"]
hinge.rotation_mode = 'XYZ'
for frame, angle in ((1, 0), (25, 70)):
    hinge.rotation_euler.x = math.radians(angle)
    hinge.keyframe_insert(data_path="rotation_euler", frame=frame)
scene.frame_set(1)
