"""Capture saved Unreal assets in the commandlet's transient world."""

from pathlib import Path

import nanite
import unreal as u


def render(objects, out, name):
    actors = u.get_editor_subsystem(u.EditorActorSubsystem)
    world = u.get_editor_subsystem(u.UnrealEditorSubsystem).get_editor_world()
    spawned = []

    def spawn(cls, location=None, rotation=None):
        actor = actors.spawn_actor_from_class(cls, location or u.Vector(), rotation or u.Rotator(), True)
        spawned.append(actor)
        return actor

    try:
        capture = spawn(u.SceneCapture2D)
        comp = capture.get_component_by_class(u.SceneCaptureComponent2D)
        comp.set_editor_property("capture_every_frame", False)
        comp.set_editor_property("capture_on_movement", False)
        comp.set_editor_property("capture_source", u.SceneCaptureSource.SCS_FINAL_COLOR_LDR)
        comp.set_editor_property("fov_angle", 36.0)
        rt = u.RenderingLibrary.create_render_target2d(world, 768, 768, u.TextureRenderTargetFormat.RTF_RGBA8)
        comp.set_editor_property("texture_target", rt)
        for pitch, yaw, power in [(-45, -120, 6), (-30, -30, 3), (-40, 75, 4)]:
            light = spawn(u.DirectionalLight, rotation=u.Rotator(pitch=pitch, yaw=yaw))
            light_comp = light.get_component_by_class(u.DirectionalLightComponent)
            light_comp.set_mobility(u.ComponentMobility.MOVABLE)
            light_comp.set_intensity(power)
        clip = next((o for o in objects if isinstance(o, u.AnimSequence)), None)
        for mesh in objects:
            if not isinstance(mesh, (u.StaticMesh, u.SkeletalMesh)):
                continue
            static = isinstance(mesh, u.StaticMesh)
            actor = spawn(u.StaticMeshActor if static else u.SkeletalMeshActor)
            component = actor.get_component_by_class(
                u.StaticMeshComponent if static else u.SkeletalMeshComponent
            )
            component.set_mobility(u.ComponentMobility.MOVABLE)
            if static:
                component.set_static_mesh(mesh)
            else:
                component.set_skeletal_mesh_asset(mesh)
            bounds = mesh.get_bounds() if static else mesh.get_imported_bounds()
            centre = bounds.origin
            distance = bounds.sphere_radius * 4
            if clip:
                options = u.AnimPoseEvaluationOptions()
                poses = [
                    clip.get_anim_pose_at_time(clip.get_play_length() * i / 2, options) for i in range(3)
                ]
                root = poses[0].get_bone_names()[0]
                offsets = [pose.get_bone_pose(root, u.AnimPoseSpaces.WORLD).translation for pose in poses]
                centre += (offsets[-1] - offsets[0]) * 0.5
                distance += 2 * (offsets[-1] - offsets[0]).length()
                if mesh.get_all_morph_target_names():
                    distance *= 1.9
            offset = u.Vector(0.45, 0.8, 0.4) * distance * 1.1
            capture.set_actor_location_and_rotation(
                centre + offset, u.MathLibrary.find_look_at_rotation(centre + offset, centre), False, False
            )
            u.SystemLibrary.execute_console_command(world, "Editor.AsyncAssetCompilationFinishAll")
            if clip:
                component.play_animation(clip, False)

            def save_capture(filename):
                comp.capture_scene()
                u.RenderingLibrary.export_render_target(world, rt, str(out), filename)
                if not (Path(out) / filename).exists():
                    raise RuntimeError("Missing " + filename)
                # ExportRenderTarget in 5.7 may append unused buffer capacity past the final PNG chunk.
                png = out / filename
                raw = png.read_bytes()
                end = raw.find(b"\x00\x00\x00\x00IEND\xaeB\x60\x82")
                if end < 0:
                    raise ValueError("Incomplete capture " + filename)
                if len(raw) > end + 12:
                    png.write_bytes(raw[: end + 12])

            for i in range(3 if clip else 1):
                if clip:
                    component.set_position(clip.get_play_length() * i / 2, False)
                    component.override_animation_data(clip, False, False, clip.get_play_length() * i / 2, 1.0)
                    # Captures share an engine frame. Invalidate the mesh scene proxy
                    # for each sample so skinning cannot reuse the previous pose.
                    # The final-color pass doesn't display custom depth.
                    component.set_render_custom_depth(i % 2 == 0)
                    component.set_bounds_scale(max(1.0, distance / bounds.sphere_radius))
                save_capture(f"{name}_{mesh.get_name()}_{i}.png")
            actors.destroy_actor(actor)
            spawned.remove(actor)
            if nanite.enabled(mesh):
                # A single scene capture may only have root clusters resident. Also draw
                # each authoring source directly, without Nanite streaming or reduction.
                layers = ["base", "high"] if nanite.available(mesh, "high") else ["base"]
                for layer in layers:
                    actor = spawn(u.DynamicMeshActor)
                    proxy = actor.get_component_by_class(u.DynamicMeshComponent)
                    proxy.configure_material_set(
                        [mesh.get_material(i) for i in range(len(mesh.static_materials))]
                    )
                    proxy.set_dynamic_mesh(nanite.geometry(mesh, layer))
                    u.SystemLibrary.execute_console_command(world, "Editor.AsyncAssetCompilationFinishAll")
                    save_capture(f"{name}_{mesh.get_name()}_source_{layer}.png")
                    actors.destroy_actor(actor)
                    spawned.remove(actor)
    finally:
        for actor in reversed(spawned):
            actors.destroy_actor(actor)
