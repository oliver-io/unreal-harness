"""Unattended regression probes. No assets saved. Run against test-surfaces.ts' fresh preview job."""

import json
import os
import runpy
import sys
import traceback
from pathlib import Path

import unreal as u

sys.path.insert(0, str(Path(__file__).parent))
import engine
from surface import check_surface


def run(file):
    job = json.loads(file.read_text())
    engine.run(job, file.parent)
    for item in job["items"]:
        folder = job["destination"] + "/" + item["name"]
        mesh = next(o for o in engine.assets(folder) if isinstance(o, (u.StaticMesh, u.SkeletalMesh)))
        manifest = json.loads((Path(item["source"]) / "manifest.json").read_text())
        data = mesh.get_editor_property("asset_import_data")
        data.set_editor_properties(
            {
                "import_rotation": u.Rotator(yaw=90),
                "import_uniform_scale": 2,
                "import_translation": u.Vector(10, 20, 30),
                "normal_import_method": u.FBXNormalImportMethod.FBXNIM_COMPUTE_NORMALS,
                "vertex_color_import_option": u.VertexColorImportOption.IGNORE,
            }
        )
        engine.import_fbx(item, manifest, folder, True, mesh)
        expected = next(iter(manifest["surfaces"].values()))
        assert expected["blocks"][0]["colors"] and expected["blocks"][0]["normals"]
        check_surface(mesh, expected, item["source"])
        if isinstance(mesh, u.StaticMesh):
            settings = mesh.get_editor_property("nanite_settings")
            settings.set_editor_property("enabled", True)
            mesh.set_editor_property("nanite_settings", settings)
            case = file.parent / "nanite"
            case.mkdir()
            test = case / "job.json"
            test.write_text(
                json.dumps(
                    {
                        "project": job["project"],
                        "mode": "checkout",
                        "asset": folder + "/" + mesh.get_name(),
                        "layer": "high",
                    }
                )
            )
            os.environ["HARNESS_BLENDER_JOB"] = str(test)
            try:
                runpy.run_path(str(Path(__file__).with_name("roundtrip.py")))
            except ValueError as error:
                assert "No separate high-resolution source" in str(error), str(error)
            else:
                raise AssertionError("Missing high-resolution source was accepted")
    file.with_name("passed.txt").write_text("Surface reimports and missing-layer rejection passed")


job_file = Path(os.environ["HARNESS_BLENDER_JOB"])
try:
    run(job_file)
except Exception:
    job_file.with_name("failure.txt").write_text(traceback.format_exc())
    raise
