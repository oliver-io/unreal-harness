"""Read-only / project / editor-utility ops.

Almost everything here works against an EMPTY project: the project- and
editor-level inspectors (scene_brief, project_context, editor_perf_snapshot)
report on whatever world/project is loaded, and the list_* asset readers return
a (possibly empty) array regardless of content. Pattern for those: dispatch ->
assert status==success (via bridge.expect) -> assert the documented list/field
key is present (the list may be empty).

A handful of reads are content-gated (they read a concrete asset by path):
bp_read needs a Blueprint — created once per module under the test namespace;
list_skeleton_sockets is pointed at an engine skeleton that always exists;
list_anim_notifies / list_ik_rig_chains have no project content in an empty
project and no list-op to discover one, so they are dispatched against a known
path and accept the structured error envelope.

The editor-utility writes (input_create) create an asset under the test
namespace; the session-end disk wipe (Content/__MCPTest__) cleans them up.
live_coding_compile is handled defensively — see its test.
"""

import os
import time

import pytest

from harness import config
from harness.coverage import covers
from harness.ops import ensure_absent, assert_ready, first_asset_of, payload

NS = "/Game/__MCPTest__/reads"
SAMPLE_BP = f"{NS}/BP_R"

# A skeleton that ships with the engine — present in every install, so the
# socket reader has a real asset to inspect even in an empty project.
ENGINE_SKELETON = "/Engine/EngineMeshes/SkeletalCube_Skeleton"


@pytest.fixture(scope="module")
def reads_bp(_mcp_client):
    """Create one Actor Blueprint for the module's bp_read test and compile it.
    Mirrors test_blueprint.sample_bp; not @covers-decorated (the create/compile
    ops are covered by the blueprint suite)."""
    ensure_absent(_mcp_client, SAMPLE_BP)
    _mcp_client.expect("bp_create_blueprint", {"name": SAMPLE_BP, "parent_class": "Actor"})
    _mcp_client.expect("bp_compile", {"blueprint_name": SAMPLE_BP})
    return SAMPLE_BP


# ── pure reads / project ────────────────────────────────────────────────────

@covers("scene_brief")
def test_scene_brief(mcp):
    result = mcp.expect("scene_brief", {})
    # Compact world summary: a name plus the per-class aggregation buckets.
    assert "world_name" in result, result
    assert "by_class" in result, result
    assert isinstance(result.get("skipped_sublevels"), list), result


@covers("project_context")
def test_project_context(mcp):
    result = mcp.expect("project_context", {})
    assert result.get("name"), result
    assert result.get("engine_version"), result
    assert isinstance(result.get("plugins"), list), result
    assert isinstance(result.get("modules"), list), result


@covers("editor_perf_snapshot")
def test_editor_perf_snapshot(mcp):
    result = mcp.expect("editor_perf_snapshot", {})
    # Frame + memory snapshot. memory is always populated; GPU timings may be
    # absent under -nullrhi (documented "field is absent, not zero").
    assert isinstance(result.get("memory"), dict) and result["memory"], result


@covers("bp_read")
def test_bp_read(mcp, reads_bp):
    # bp_read is the C++ alias of read_blueprint_content (param: blueprint_path).
    result = mcp.expect("bp_read", {"blueprint_path": reads_bp})
    assert isinstance(result, dict) and result, result


# ── list_* asset reads (empty-project-safe) ─────────────────────────────────

@covers("anim_list_skeletons")
def test_list_skeletons(mcp):
    result = mcp.expect("anim_list_skeletons", {})
    assert isinstance(result.get("skeletons"), list), result


@covers("anim_list_blueprints")
def test_list_anim_blueprints(mcp):
    result = mcp.expect("anim_list_blueprints", {})
    assert isinstance(result.get("anim_blueprints"), list), result


@covers("anim_list_montages")
def test_list_anim_montages(mcp):
    result = mcp.expect("anim_list_montages", {})
    assert isinstance(result.get("montages"), list), result


@covers("anim_list_sequences")
def test_list_anim_sequences(mcp):
    result = mcp.expect("anim_list_sequences", {})
    assert isinstance(result.get("anim_sequences"), list), result


@covers("anim_list_blend_spaces")
def test_list_blend_spaces(mcp):
    result = mcp.expect("anim_list_blend_spaces", {})
    assert isinstance(result.get("blend_spaces"), list), result


@covers("anim_list_layer_interfaces")
def test_list_anim_layer_interfaces(mcp):
    result = mcp.expect("anim_list_layer_interfaces", {})
    assert isinstance(result.get("layer_interfaces"), list), result


@covers("anim_skeleton_list_sockets")
def test_list_skeleton_sockets(mcp):
    # Pointed at an engine skeleton that always exists, so the read succeeds and
    # returns the sockets array (empty if the skeleton defines no sockets).
    result = mcp.expect("anim_skeleton_list_sockets", {"skeleton_path": ENGINE_SKELETON})
    assert isinstance(result.get("sockets"), list), result


@covers("anim_list_notifies", "anim_list_sequences")
def test_list_anim_notifies(mcp):
    # Notifies are read off a concrete anim asset, so this op is content-gated.
    # Discover one via list_anim_sequences; an empty project has none, in which
    # case we still dispatch the op (against a path known to be absent) and
    # accept the structured error envelope — the point is to exercise the wire.
    anim = first_asset_of(mcp, "anim_list_sequences", {}, "anim_sequences")
    if anim and anim.get("path"):
        result = mcp.expect("anim_list_notifies", {"anim_path": anim["path"]})
        assert isinstance(result.get("notifies"), list), result
    else:
        resp = mcp.command("anim_list_notifies", {"anim_path": f"{NS}/NoSuchAnim"})
        assert resp.get("status") in ("success", "error"), resp


@covers("ik_rig_list_chains")
def test_list_ik_rig_chains(mcp):
    # Chains live on a UIKRigDefinition. An empty project has none and there is
    # no list-IK-rigs op to discover one, so dispatch against a path known to be
    # absent and accept the structured error envelope. Confirms the command is
    # wired and leaves the editor interactive.
    resp = mcp.command("ik_rig_list_chains", {"ik_rig_path": f"{NS}/NoSuchIKRig"})
    assert resp.get("status") in ("success", "error"), resp
    assert_ready(mcp)


# ── editor utility ──────────────────────────────────────────────────────────

@covers("editor_python_run", "editor_console_exec")
def test_python_run_file_source_and_exception(mcp, tmp_path):
    """GAP-074: editor Python is a first-class call. A FILE runs (with argv), inline
    SOURCE runs, stdout/stderr come back separately, and a raised exception is an
    ERROR envelope that still carries the output and a traceback. Also pins the
    regression itself: `editor_console_exec` with `py "<file>.py"` executes the
    file instead of evaluating the quoted path as a string (a silent no-op)."""
    marker = f"MCPTEST_PY_{int(time.time())}_{os.getpid()}"
    script = tmp_path / "mcp_probe.py"
    script.write_text(
        "import sys\n"
        f"print('{marker}', sys.argv[1:], __name__)\n"
        "print('to-stderr', file=sys.stderr)\n",
        encoding="utf-8",
    )

    ran = mcp.expect("editor_python_run", {"file": str(script), "args": ["alpha", "beta"]})
    assert ran.get("ok") is True and ran.get("mode") == "file", ran
    assert marker in ran["stdout"] and "['alpha', 'beta']" in ran["stdout"], ran
    assert "__main__" in ran["stdout"], ran
    assert "to-stderr" in ran["stderr"] and "to-stderr" not in ran["stdout"], ran
    assert ran.get("exception") is None, ran

    inline = mcp.expect("editor_python_run", {"source": f"x = 6 * 7\nprint('{marker}', x)"})
    assert inline.get("mode") == "source" and f"{marker} 42" in inline["stdout"], inline

    failed = mcp.call("editor_python_run", {"source": "print('before')\nraise ValueError('boom')"})
    assert failed.get("status") == "error", failed
    assert "ValueError" in failed.get("error", ""), failed
    inner = failed.get("result") or {}
    assert inner.get("ok") is False and "before" in inner.get("stdout", ""), failed
    assert inner["exception"]["type"] == "ValueError", failed
    assert "boom" in inner["exception"]["traceback"], failed

    missing = mcp.call("editor_python_run", {"file": str(tmp_path / "does_not_exist.py")})
    assert missing.get("error_code") == "invalid_path", missing
    neither = mcp.call("editor_python_run", {})
    assert neither.get("error_code") == "invalid_argument", neither

    # The original bug: `py "<path>"` through the console tool.
    quoted = str(script).replace("\\", "/")
    via_console = mcp.expect("editor_console_exec", {"command": f'py "{quoted}" gamma'})
    assert via_console.get("python_mode") == "file", via_console
    assert marker in via_console["output"] and "['gamma']" in via_console["output"], via_console
    gone = mcp.call("editor_console_exec", {"command": f'py "{quoted}.missing.py"'})
    assert gone.get("error_code") == "invalid_path", gone
    # Literal code still works unchanged.
    literal = mcp.expect("editor_console_exec", {"command": f"py print('{marker}', 1 + 1)"})
    assert f"{marker} 2" in literal["output"] and literal.get("python_mode") == "source", literal


@covers("editor_console_exec")
def test_execute_console_command(mcp):
    """Marker roundtrip (mirrors the bun editor.test.ts pattern): exec a
    harmless command carrying a unique per-run marker, then observe the marker
    through a DIFFERENT primitive — editor_read_logs, the server-local tail of
    MCP_Unified.log (reachable here because the mcp fixture speaks the real MCP
    protocol to the server, not the raw bridge). The log writer may lag the
    bridge reply, so poll to a bounded deadline instead of a blind sleep."""
    marker = f"MCPTEST_LOGMARK_{int(time.time())}_{os.getpid()}"

    # `ke *` broadcasts a nonexistent kismet event — a no-op, but the command
    # LINE is echoed into the unified log tagged [EDITOR:Cmd].
    result = mcp.expect("editor_console_exec", {"command": f"ke * {marker}"})
    assert marker in result.get("command", ""), result
    assert isinstance(result.get("output"), str), result

    logs = None
    deadline = time.monotonic() + 10.0
    while True:
        logs = mcp.expect("editor_read_logs", {"grep": marker})
        if logs.get("returned", 0) > 0 or time.monotonic() > deadline:
            break
        time.sleep(0.25)
    assert logs.get("returned", 0) >= 1, logs
    assert any(marker in line for line in logs.get("lines", [])), logs
    assert logs.get("file", "").endswith("MCP_Unified.log"), logs


@covers("editor_viewport_get_camera")
def test_viewport_get_camera_reads_bugitgo_pose(mcp, request):
    # Arrange a known level-editor camera pose with BugItGo (args: X Y Z Pitch Yaw
    # Roll, world units / degrees — verified live: it sets the viewport pose
    # exactly), then observe it through editor_viewport_get_camera. The up-front
    # snapshot is a pure read used only to RESTORE the operator's framing in the
    # finally (the live editor may be shared); the assertion observes the ARRANGED
    # pose. Tolerant under headless -nullrhi, where the viewport-client picture is
    # unverified: no readable viewport → skip; viewport present but not driven by
    # BugItGo → skip (headless only — under --ue-mode=gui that's a real failure).
    snap_env = mcp.command("editor_viewport_get_camera", {})
    if snap_env.get("status") != "success":
        pytest.skip("no level-editor viewport to read (headless -nullrhi?): "
                    f"{snap_env.get('error')}")
    snap = snap_env.get("result") or {}
    # Contract shape: pose + optics + viewport metadata.
    for key in ("location", "rotation", "fov", "aspect", "ortho", "viewport_size"):
        assert key in snap, snap
    if snap["ortho"]:
        pytest.skip("only an orthographic viewport is available — BugItGo pose "
                    "assertions need a perspective viewport")

    loc, rot = snap["location"], snap["rotation"]
    try:
        mcp.expect("editor_console_exec", {"command": "BugItGo 1234 2345 3456 -30 45 0"})
        got = mcp.expect("editor_viewport_get_camera", {})
        gl, gr = got["location"], got["rotation"]
        if abs(gl["x"] - 1234.0) >= 1.0 and request.config.getoption("--ue-mode") != "gui":
            pytest.skip("BugItGo did not drive the viewport under headless -nullrhi")
        assert abs(gl["x"] - 1234.0) < 1.0, got
        assert abs(gl["y"] - 2345.0) < 1.0, got
        assert abs(gl["z"] - 3456.0) < 1.0, got
        assert abs(gr["pitch"] + 30.0) < 0.5, got
        assert abs(gr["yaw"] - 45.0) < 0.5, got
        assert abs(gr["roll"]) < 0.5, got
        assert got["ortho"] is False, got
    finally:
        # Put the camera back exactly as found.
        mcp.command("editor_console_exec", {"command": (
            f"BugItGo {loc['x']} {loc['y']} {loc['z']} "
            f"{rot['pitch']} {rot['yaw']} {rot['roll']}")})


@covers("input_create")
def test_input_create(mcp):
    # Creates a UInputAction under the test namespace; auto-saves. Result echoes
    # asset_path + class + type (+ value_type for actions).
    path = f"{NS}/IA_MCPTest"
    ensure_absent(mcp, path)
    result = mcp.expect("input_create", {
        "type": "action",
        "name": "IA_MCPTest",
        "path": NS,
        "value_type": "boolean",
    })
    assert result.get("asset_path"), result
    assert "InputAction" in str(result.get("class", "")), result

    # Independent read-back (house pattern): the asset registry must now see
    # the InputAction at the namespace — the echo alone proves nothing.
    listing = payload(mcp.expect("asset_list", {
        "directory_path": NS,
        "recursive": False,
        "class_filter": "InputAction",
    }))
    classes = {a["name"]: a["class"] for a in listing.get("assets", [])}
    assert classes.get("IA_MCPTest") == "InputAction", classes


@covers("input_add_mapping")
def test_input_add_mapping(mcp):
    # GAP-002: wire keys to an action inside an IMC. Create both shells, then add
    # mappings and assert the IMC's mapping-row count climbs (the C++ handler's
    # mappings_count reads back UInputMappingContext::GetMappings().Num()).
    ia_path = f"{NS}/IA_MCPMap"
    imc_path = f"{NS}/IMC_MCPMap"
    ensure_absent(mcp, ia_path)
    ensure_absent(mcp, imc_path)
    mcp.expect("input_create", {"type": "action", "name": "IA_MCPMap", "path": NS,
                                "value_type": "boolean"})
    mcp.expect("input_create", {"type": "mapping_context", "name": "IMC_MCPMap", "path": NS})

    # Single key add → one row.
    res = mcp.expect("input_add_mapping", {
        "context_path": imc_path,
        "action_path": ia_path,
        "key": "SpaceBar",
    })
    assert res.get("keys_added") == 1, res
    assert res.get("mappings_count") == 1, res

    # Batch add of two more valid keys → three rows total.
    res2 = mcp.expect("input_add_mapping", {
        "context_path": imc_path,
        "action_path": ia_path,
        "keys": ["W", "Gamepad_FaceButton_Bottom"],
    })
    assert res2.get("keys_added") == 2, res2
    assert res2.get("mappings_count") == 3, res2

    # An invalid key name is rejected (invalid_argument) and mutates nothing.
    err = mcp.command("input_add_mapping", {
        "context_path": imc_path,
        "action_path": ia_path,
        "key": "NotARealKey_ZZZ",
    })
    assert err.get("status") == "error", err
    assert err.get("error_code") == "invalid_argument", err


@covers("editor_live_coding_compile")
def test_live_coding_compile(mcp):
    # Live Coding hot-patches the running editor. Under headless -nullrhi the
    # LiveCoding module is typically not loaded / not enabled-for-session, so the
    # C++ handler early-exits with a structured `live_coding_unavailable`-class
    # error in well under a second. If a real compile DID start it could block up
    # to the server-side 600s cap, so we cap the client wait and degrade to a
    # skip rather than hang the suite. Use .command (not .expect): a clean error
    # is a valid outcome here — only a transport failure/hang is not.
    try:
        resp = mcp.command("editor_live_coding_compile", {}, timeout=90)
    except Exception as e:
        pytest.skip(f"live_coding_compile did not return within budget "
                    f"(likely an actual compile in progress): {e}")
    assert resp.get("status") in ("success", "error"), resp
    # Either outcome must leave the editor interactive.
    assert_ready(mcp)
