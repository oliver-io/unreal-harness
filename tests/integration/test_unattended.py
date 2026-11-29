"""Unattended mode (docs/USAGE.md §1.15) — an editor verification pass that runs
while the owner keeps working: no background CPU throttle, a PIE window that never
takes the foreground, captures that need no visible window.

Each claim is observed through a primitive other than the one that made it:

  * editor_set_unattended's switch is read back through mcp_status (a different
    command, answered on the bridge's network thread);
  * the throttle opt-out is read from the per-frame snapshot (`throttled` is the
    engine's own ShouldThrottleCPUUsage(), harness opt-out included), not from the
    tool that set it;
  * the non-activating PIE window is read back through pie_get_state.pie_window,
    which asks the OS (GetForegroundWindow, IsIconic, DWM cloaking);
  * an offscreen capture is checked on the PNG on disk (IHDR dimensions), not on
    the envelope's image_size.

Minimizing a window or switching virtual desktops cannot be done from a tool, so
the "editor minimized" leg is a manual live step (docs/BUGS.md GAP-105 … GAP-107);
render:"offscreen" exercises the same render path with the window visible.

Needs plugin protocol 6. Every test restores the mode it found.
"""

import os

import pytest

from harness.coverage import covers
from harness.ops import assert_ready, rejected
from integration.test_pie import _acquire_pie, _png_dimensions, _wait_for_pie

POSE = {
    "location": {"x": 0.0, "y": 0.0, "z": 500.0},
    "rotation": {"pitch": -90.0, "yaw": 0.0, "roll": 0.0},
    "fov": 90.0,
}


def _protocol(mcp) -> int:
    return int(mcp.expect("mcp_status", {}).get("protocol") or 1)


@pytest.fixture
def needs_protocol_6(mcp):
    if _protocol(mcp) < 6:
        pytest.skip("the loaded editor plugin predates unattended mode (protocol 6)")


@pytest.fixture
def restore_unattended(mcp):
    """Put the session's unattended switch back the way the test found it."""
    before = mcp.expect("mcp_status", {}).get("unattended") or {}
    yield before
    mcp.command("editor_set_unattended", {"enabled": bool(before.get("enabled"))})


@covers("mcp_status")
def test_mcp_status_reports_the_unattended_snapshot(mcp, needs_protocol_6):
    status = mcp.expect("mcp_status", {})
    block = status.get("unattended")
    assert isinstance(block, dict), status
    assert isinstance(block.get("enabled"), bool), block
    assert block.get("source") in ("env", "command_line", "tool", "off"), block
    throttle = block.get("throttle")
    rate = block.get("frame_rate")
    # Null only before the first sampled frame; an interactive editor has ticked.
    assert isinstance(throttle, dict) and isinstance(rate, dict), block
    for key in (
        "throttled", "harness_override_active", "engine_would_throttle",
        "setting_throttle_cpu_when_not_foreground", "app_foreground", "app_has_focus",
        "all_windows_minimized",
    ):
        assert isinstance(throttle.get(key), bool), (key, throttle)
    assert rate.get("frames", 0) > 0 and rate.get("fps", 0) > 0, rate
    # The override never coexists with a throttle: the engine consults it first.
    if throttle["harness_override_active"]:
        assert throttle["throttled"] is False, throttle


@covers("editor_set_unattended")
def test_editor_set_unattended_switches_the_session(mcp, needs_protocol_6, restore_unattended):
    on = mcp.expect("editor_set_unattended", {"enabled": True})
    assert on.get("enabled") is True, on
    # A different primitive agrees, and the opt-out is live from the next frame on.
    status = mcp.expect("mcp_status", {})
    block = status["unattended"]
    assert block["enabled"] is True and block["source"] == "tool", block
    # Sampled once per frame: poll a few times for the frame after the switch.
    for _ in range(20):
        throttle = mcp.expect("mcp_status", {})["unattended"]["throttle"]
        if throttle["harness_override_active"]:
            break
    assert throttle["harness_override_active"] is True, throttle
    assert throttle["throttled"] is False, throttle

    off = mcp.expect("editor_set_unattended", {"enabled": False})
    assert off.get("enabled") is False and off.get("previous") is True, off
    assert mcp.expect("mcp_status", {})["unattended"]["source"] == "off"
    assert_ready(mcp)


@covers("editor_set_unattended")
def test_editor_set_unattended_requires_enabled(mcp, needs_protocol_6):
    # `enabled` is required by the schema: the server refuses the call before it
    # reaches the editor (USAGE §1.9) — invalid_params, with the isError flag set.
    resp = rejected(mcp, "editor_set_unattended", {})
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "invalid_params", resp
    assert_ready(mcp)


@pytest.mark.gui_only
@covers("pie_start", "pie_get_state", "pie_capture_from_pose")
def test_unattended_pie_window_and_offscreen_capture(mcp, needs_protocol_6, restore_unattended, tmp_path):
    mcp.expect("editor_set_unattended", {"enabled": True})
    acquired = False
    try:
        started = _acquire_pie(mcp, requester="pytest unattended")
        acquired = True
        start_result = started.get("result") or started
        assert start_result.get("unattended") is True, started
        assert start_result.get("pie_window") in (
            "harness_non_activating", "engine_default_multi_client",
        ), started
        assert _wait_for_pie(mcp, want_running=True), "PIE never reached is_running"

        state = mcp.expect("pie_get_state", {})
        window = state.get("pie_window") or {}
        assert window.get("exists") is True, state
        if start_result.get("pie_window") == "harness_non_activating":
            # The OS says: ours, and not the foreground window.
            assert window.get("created_by_harness") is True, window
            assert window.get("foreground") is False, window
        # A harness-started session is never throttled.
        throttle = state["unattended"]["throttle"]
        assert throttle["throttled"] is False, throttle

        # Offscreen capture at an explicit size: the PNG on disk has that size.
        shot = mcp.expect("pie_capture_from_pose", {
            **POSE, "render": "offscreen", "width": 640, "height": 360,
            "filename": "pytest_unattended_offscreen", "directory": str(tmp_path),
        })
        assert shot.get("status") == "captured", shot
        assert shot.get("render_path") == "offscreen", shot
        assert shot.get("ui_layer_included") is False, shot
        assert shot.get("pose_verified") is True, shot
        assert shot.get("offscreen_size_source") == "request", shot
        assert shot.get("offscreen_draws", 0) >= 8, shot
        path = shot.get("path") or shot.get("file_path")
        assert path and os.path.isfile(path), shot
        assert _png_dimensions(path) == (640, 360)
        rendered = shot.get("rendered_pose") or {}
        assert abs(rendered["location"]["z"] - 500.0) <= 1.0, shot

        # require_ui refuses the offscreen path and writes nothing.
        refused = mcp.command("pie_capture_from_pose", {
            **POSE, "render": "offscreen", "require_ui": True,
            "filename": "pytest_unattended_refused", "directory": str(tmp_path),
        })
        assert refused.get("status") == "error", refused
        assert refused.get("error_code") == "engine_busy", refused
        assert not os.path.exists(os.path.join(str(tmp_path), "pytest_unattended_refused.png"))

        # The real viewport renders again after the offscreen capture: a window
        # capture of the same pose succeeds (window visible in this test).
        if not window.get("minimized"):
            again = mcp.expect("pie_capture_from_pose", {
                **POSE, "render": "window",
                "filename": "pytest_unattended_window", "directory": str(tmp_path),
            })
            assert again.get("render_path") == "window", again
            assert again.get("ui_layer_included") is True, again
            assert again.get("pose_verified") is True, again
        assert_ready(mcp)
    finally:
        if acquired:
            mcp.command("pie_stop", {})
            _wait_for_pie(mcp, want_running=False)
        assert_ready(mcp)
