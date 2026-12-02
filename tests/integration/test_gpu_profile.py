"""GPU profiling (docs/USAGE.md §2.17 "GPU profiling") — editor_gpu_sample, editor_gpu_compare
and editor_perf_snapshot `last_frame`.

Each claim is observed through a primitive other than the one that made it:

  * the number of frames a sample says it recorded is checked against the engine's own
    frame counter (editor_perf_snapshot.frame_counter before and after) — the sampler cannot
    have recorded more frames than the engine ran;
  * a pass breakdown is checked on the CSV capture FILE on disk (the server parsed it; the
    test reads it independently and finds the GPU/* columns the passes came from);
  * an A/B of a sample against itself must come back inconclusive for every metric.

Headless (-nullrhi) runs have no GPU: gpu_ms is absent and the warning says so — the test
accepts that and checks the CPU-side series. Render-dependent legs (PIE at a pose) are
gui_only. Needs plugin protocol 10.
"""

import os

import pytest

from harness.coverage import covers
from harness.ops import assert_ready, rejected
from integration.test_pie import _acquire_pie, _wait_for_pie

POSE = {
    "location": {"x": 0.0, "y": 0.0, "z": 500.0},
    "rotation": {"pitch": -90.0, "yaw": 0.0, "roll": 0.0},
    "fov": 90.0,
}
METRICS = ("frame_ms", "game_thread_ms", "render_thread_ms", "rhi_thread_ms", "gpu_ms", "draw_calls", "primitives")


def _protocol(mcp) -> int:
    return int(mcp.expect("mcp_status", {}).get("protocol") or 1)


@pytest.fixture
def needs_protocol_10(mcp):
    if _protocol(mcp) < 10:
        pytest.skip("the loaded editor plugin predates editor_gpu_sample (protocol 10)")


@covers("editor_perf_snapshot")
def test_perf_snapshot_reports_the_last_frame(mcp, needs_protocol_10):
    snap = mcp.expect("editor_perf_snapshot", {})
    last = snap.get("last_frame")
    assert isinstance(last, dict), snap
    for key in ("frame_ms", "game_thread_ms", "render_thread_ms", "rhi_thread_ms", "gpu_ms",
                "draw_calls", "primitives", "render_resolution", "shader_jobs_remaining",
                "pso_precache_requests", "gpu_timestamps_supported"):
        assert key in last, last
    assert last["frame_ms"] >= 0, last


@covers("editor_gpu_sample")
def test_gpu_sample_records_the_frames_the_engine_ran(mcp, needs_protocol_10):
    before = mcp.expect("editor_perf_snapshot", {})["frame_counter"]
    result = mcp.expect("editor_gpu_sample", {
        "frames": 20, "warmup_frames": 2, "pass_breakdown": False, "label": "pytest_cpu",
    })
    after = mcp.expect("editor_perf_snapshot", {})["frame_counter"]

    assert result["state"] == "done", result
    assert result["frames"] == 20, result
    # The engine ran at least warm-up + sampled frames while the sample was taken.
    assert after - before >= 22, (before, after)
    for metric in METRICS:
        assert metric in result["metrics"], result["metrics"]
    frame = result["metrics"]["frame_ms"]
    assert frame["n"] == 20, frame
    assert frame["min"] <= frame["median"] <= frame["p95"] <= frame["max"], frame
    assert result["passes"] == [], result
    assert "pass_breakdown was false" in result["passes_unavailable"], result
    if not result.get("gpu_frames"):
        # -nullrhi: no GPU — said plainly, never a fake zero.
        assert result["metrics"]["gpu_ms"] is None, result
        assert any("No GPU frame times" in w for w in result["warnings"]), result
    assert_ready(mcp)


@covers("editor_gpu_sample")
def test_gpu_sample_pass_breakdown_comes_from_the_csv_file(mcp, needs_protocol_10):
    result = mcp.expect("editor_gpu_sample", {"frames": 30, "warmup_frames": 5, "label": "pytest_passes"})
    csv = result.get("csv") or {}
    assert csv.get("status") in ("written", "busy", "failed", "write_timeout", "not_compiled", "unavailable"), csv
    if csv.get("status") == "written":
        path = csv.get("file")
        assert path and os.path.isfile(path), csv
        if result["passes"]:
            with open(path, "rb") as fh:
                head = fh.read(4096)
            if head[:2] != b"\x1f\x8b":  # a compressed capture is checked by the server's parser tests
                header = head.split(b"\n", 1)[0].decode("utf-8", "replace").split(",")
                gpu_cols = {c[4:] for c in header if c.startswith("GPU/")}
                for p in result["passes"]:
                    assert p["name"] in gpu_cols, (p, sorted(gpu_cols))
    if not result["passes"]:
        assert result.get("passes_unavailable"), result
    assert_ready(mcp)


@covers("editor_gpu_sample")
def test_gpu_compare_of_a_sample_with_itself_is_inconclusive(mcp, needs_protocol_10):
    a = mcp.expect("editor_gpu_sample", {"frames": 40, "warmup_frames": 0, "pass_breakdown": False})
    cmp = mcp.expect("editor_gpu_compare", {"baseline": [a["sample_id"]], "candidate": [a["sample_id"]]})
    assert isinstance(cmp["metrics"], dict), cmp
    for row in cmp["metrics"].values():
        assert row["verdict"] in ("inconclusive", "no_data"), row
        if row["verdict"] == "inconclusive":
            assert row["delta"] == 0, row
    assert any("same sample is on both sides" in w for w in cmp["warnings"]), cmp


@covers("editor_gpu_sample")
def test_gpu_sample_refuses_a_half_pose_and_bad_ranges(mcp, needs_protocol_10):
    resp = mcp.command("editor_gpu_sample", {"location": POSE["location"]})
    assert resp.get("status") == "error" and resp.get("error_code") == "invalid_argument", resp
    resp = rejected(mcp, "editor_gpu_sample", {"frames": 1})
    assert resp.get("error_code") == "invalid_params", resp
    resp = mcp.command("editor_gpu_compare", {"baseline": ["gpu_nope"], "candidate": ["gpu_nope2"]})
    assert resp.get("error_code") == "invalid_argument", resp
    assert_ready(mcp)


@pytest.mark.gui_only
@covers("editor_gpu_sample", "pie_capture_from_pose")
def test_gpu_sample_at_a_pose_in_pie(mcp, needs_protocol_10):
    acquired = False
    try:
        _acquire_pie(mcp, requester="pytest gpu sample")
        acquired = True
        assert _wait_for_pie(mcp, want_running=True), "PIE never reached is_running"
        result = mcp.expect("editor_gpu_sample", {**POSE, "frames": 60, "warmup_frames": 30, "label": "pytest_pose"})
        assert result["mode"] == "pie", result
        cap = result.get("pose_capture") or {}
        assert cap.get("pose_verified") is True, cap
        assert cap.get("path") and os.path.isfile(cap["path"]), cap
        assert cap.get("restored") is True, cap
        assert result["gpu_frames"] > 0, result
        assert result["metrics"]["gpu_ms"]["mean"] > 0, result
        assert_ready(mcp)
    finally:
        if acquired:
            mcp.command("pie_stop", {})
            _wait_for_pie(mcp, want_running=False)
        assert_ready(mcp)
