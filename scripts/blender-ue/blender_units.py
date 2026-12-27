import bpy
from mathutils import Matrix


def convert_units(scene, factor, units_per_metre):
    # FBX import puts the file's unit conversion on root objects. Move that
    # conversion into mesh, rest bone and translation data, keeping rotations.
    transform = Matrix.Scale(factor, 4)
    root_actions = {
        obj.animation_data.action
        for obj in scene.objects
        if not obj.parent and obj.animation_data and obj.animation_data.action
    }
    for obj in scene.objects:
        obj.location *= factor if obj.parent else units_per_metre
        if not obj.parent:
            obj.scale *= units_per_metre / factor
        inv = obj.matrix_parent_inverse.copy()
        inv.translation *= factor
        obj.matrix_parent_inverse = inv
    for mesh in bpy.data.meshes:
        mesh.transform(transform, shape_keys=True)
    for rig in bpy.data.armatures:
        rig.transform(transform)
    for obj in scene.objects:
        if obj.type == "ARMATURE":
            bpy.context.view_layer.objects.active = obj
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.object.mode_set(mode="OBJECT")
    for action in bpy.data.actions:
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for curve in bag.fcurves:
                        if curve.data_path == "location" and action in root_actions:
                            multiplier = units_per_metre
                        elif curve.data_path == "scale" and action in root_actions:
                            multiplier = units_per_metre / factor
                        elif curve.data_path == "location" or curve.data_path.endswith(".location"):
                            multiplier = factor
                        else:
                            continue
                        for key in curve.keyframe_points:
                            key.co.y *= multiplier
                            key.handle_left.y *= multiplier
                            key.handle_right.y *= multiplier
                        curve.update()
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1 / units_per_metre
    scene.frame_set(scene.frame_start)
