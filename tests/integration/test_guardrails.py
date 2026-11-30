"""Guardrails added for GAP-080..089 — the editor-side half of each contract.

Every test here is headless-safe (no PIE, no viewport, no project content): it
arranges through one primitive and observes through a DIFFERENT one, or asserts a
documented refusal envelope. The server-side half of each contract (strict
parameter validation, the PIE lease heartbeat, `/status` blocked-vs-down) is
pinned without an editor by the bun unit tests
(`src/server/test/strict-params.test.ts`, `pie_lease_heartbeat.test.ts`,
`editor_blocked.test.ts`).

What needs PIE or a human (a real modal dialog, a networked PIE session, an
Escape reaching a game) is NOT simulated here — see each GAP entry's
"Verify live" steps in docs/BUGS.md.
"""

import json
import os
import time

import pytest

from harness.coverage import covers
from harness.ops import assert_ready, ensure_absent, rejected

NS = "/Game/__MCPTest__/guardrails"
BP = f"{NS}/BP_Guard"


@pytest.fixture(scope="module")
def guard_bp(_mcp_client):
    """A Blueprint with one float variable, compiled — the subject for the
    variable-default and graph-listing checks."""
    ensure_absent(_mcp_client, BP)
    _mcp_client.expect("bp_create_blueprint", {"name": BP, "parent_class": "Actor"})
    _mcp_client.expect("bp_create_variable", {
        "blueprint_name": BP,
        "variable_name": "Speed",
        "variable_type": "float",
    })
    _mcp_client.expect("bp_compile", {"blueprint_name": BP})
    return BP


# ── GAP-080: unknown parameters / asset_save ─────────────────────────────────

@covers("asset_save")
def test_unknown_parameter_is_rejected_not_dropped(mcp):
    """The original damage: `asset_save {asset_path}` (real key: asset_paths) lost
    its argument and saved every dirty package. It must be refused, naming the
    closest valid key, and nothing must be saved."""
    resp = rejected(mcp, "asset_save", {"asset_path": f"{NS}/DoesNotMatter"})
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "invalid_params", resp
    assert "asset_paths" in resp.get("error", ""), resp
    assert_ready(mcp)


@covers("asset_save")
def test_asset_save_never_means_everything_by_default(mcp):
    """An empty call is refused; saving everything must be asked for, and
    dry_run lists what that would write without writing it."""
    empty = mcp.call("asset_save", {})
    assert empty.get("error_code") == "invalid_argument", empty
    both = mcp.call("asset_save", {"asset_paths": [f"{NS}/X"], "all_dirty": True})
    assert both.get("error_code") == "invalid_argument", both

    preview = mcp.expect("asset_save", {"all_dirty": True, "dry_run": True})
    assert preview.get("dry_run") is True, preview
    would = preview["diff"]["would_save"]
    assert isinstance(would, list), preview
    for entry in would:
        assert entry["kind"] in ("map", "content") and "package" in entry, entry
    # A preview changes nothing: the same preview again lists the same packages.
    again = mcp.expect("asset_save", {"all_dirty": True, "dry_run": True})
    assert {e["package"] for e in again["diff"]["would_save"]} == {e["package"] for e in would}


@covers("asset_save", "asset_list")
def test_asset_save_dry_run_with_paths_writes_nothing(mcp, guard_bp):
    """Arrange: dirty a Blueprint (add a variable, no save). Act: dry-run save.
    Observe through the preview itself that it is still dirty afterwards."""
    mcp.expect("bp_create_variable", {
        "blueprint_name": guard_bp, "variable_name": f"Tmp{int(time.time())}", "variable_type": "bool",
    })
    first = mcp.expect("asset_save", {"asset_paths": [guard_bp], "dry_run": True})
    entry = first["diff"]["would_save"][0]
    assert entry["package"] == guard_bp and entry["dirty"] is True, first
    second = mcp.expect("asset_save", {"asset_paths": [guard_bp], "dry_run": True})
    assert second["diff"]["would_save"][0]["dirty"] is True, "dry_run must not have saved the package"
    missing = mcp.expect("asset_save", {"asset_paths": [f"{NS}/Nope"], "dry_run": True})
    assert missing["diff"]["would_fail"][0]["path"] == f"{NS}/Nope", missing


@covers("asset_fixup_redirectors")
def test_fixup_redirectors_requires_a_folder(mcp):
    """No default folder: an omitted directory_path used to sweep all of /Game."""
    resp = rejected(mcp, "asset_fixup_redirectors", {})
    assert resp.get("error_code") == "invalid_params", resp
    scoped = mcp.expect("asset_fixup_redirectors", {"directory_path": NS, "dry_run": True})
    assert scoped.get("redirectors_found", 0) >= 0, scoped


# ── GAP-081: actor_spawn world ───────────────────────────────────────────────

@covers("actor_spawn")
def test_actor_spawn_world_pie_requires_pie(mcp):
    """world:'pie' with no PIE session is a clean not_in_pie — never a silent
    editor-world spawn. Observe through actor_query that nothing was spawned."""
    name = f"MCPGuardPie_{os.getpid()}"
    resp = mcp.call("actor_spawn", {
        "class_path": "/Script/Engine.PointLight", "name": name, "world": "pie",
    })
    assert resp.get("error_code") == "not_in_pie", resp
    found = mcp.expect("actor_query", {"name_pattern": name})
    assert found.get("actors", []) == [], found


@covers("actor_spawn", "actor_delete")
def test_actor_spawn_reports_its_world(mcp):
    name = f"MCPGuardEd_{os.getpid()}"
    spawned = mcp.expect("actor_spawn", {
        "class_path": "/Script/Engine.PointLight", "name": name, "world": "editor",
    })
    try:
        assert spawned["world_type"] == "editor" and spawned["pie_running"] is False, spawned
        assert "note" not in spawned, spawned  # the note is only for a spawn made while PIE runs
    finally:
        mcp.command("actor_delete", {"name": spawned["actor"]["name"]})


# ── GAP-083: editor_python_run ───────────────────────────────────────────────

@covers("editor_python_run")
def test_python_run_has_unreal_preimported_and_isolated_globals(mcp):
    ran = mcp.expect("editor_python_run", {"source": "print(type(unreal.SystemLibrary).__name__)"})
    assert ran.get("ok") is True and ran["stdout"].strip(), ran

    mcp.expect("editor_python_run", {"source": "mcp_guard_leak = 41"})
    leaked = mcp.call("editor_python_run", {"source": "print(mcp_guard_leak)"})
    assert leaked.get("status") == "error" and "NameError" in leaked.get("error", ""), leaked


@covers("editor_python_run")
def test_python_run_named_session_persists_until_reset(mcp):
    session = f"guard_{os.getpid()}"
    first = mcp.expect("editor_python_run", {"source": "counter = 41", "session": session})
    assert first["session"] == session and "counter" in first["session_names"], first
    second = mcp.expect("editor_python_run", {"source": "counter += 1\nprint(counter)", "session": session})
    assert second["stdout"].strip() == "42", second
    # Another session does not see it.
    other = mcp.call("editor_python_run", {"source": "print(counter)", "session": session + "_b"})
    assert other.get("status") == "error", other
    # reset_session empties the namespace first.
    reset = mcp.call("editor_python_run", {"source": "print(counter)", "session": session, "reset_session": True})
    assert reset.get("status") == "error" and "NameError" in reset.get("error", ""), reset


@covers("editor_python_run")
def test_python_run_exposes_the_pie_world_helpers(mcp):
    """GAP-095. Outside PIE the authoritative PIE world is None — and it is NOT the
    editor world (which get_editor_world() returns); spawning there is refused."""
    state = mcp.expect("pie_get_state", {})
    assert state.get("is_running") is False, "this test needs PIE stopped"
    ran = mcp.expect("editor_python_run", {"source": "\n".join([
        "print(mcp_pie_world() is None)",
        "print(unreal.MCPPythonLibrary.get_pie_world() is None)",
        "print(unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world() is not None)",
    ])})
    assert ran["stdout"].split() == ["True", "True", "True"], ran
    refused = mcp.call("editor_python_run", {"source": "mcp_pie_spawn_actor(unreal.Actor)"})
    assert refused.get("status") == "error" and "PIE is not running" in refused.get("error", ""), refused
    # The helpers are re-bound on every run of a named session too.
    session = f"guard_pie_{os.getpid()}"
    named = mcp.expect("editor_python_run", {"source": "print(callable(mcp_pie_world))", "session": session,
                                             "reset_session": True})
    assert named["stdout"].strip() == "True" and "mcp_pie_world" in named["session_names"], named


@covers("editor_python_run")
def test_python_run_widget_rect_reports_why_a_rect_is_empty(mcp):
    """GAP-115, headless-safe. mcp_widget_rect is pre-defined; for no widget, or a widget
    that was never constructed for display, it returns an empty rect WITH a reason —
    never the silent zero rect get_cached_geometry() + SlateLibrary gave scripts."""
    ran = mcp.expect("editor_python_run", {"source": "\n".join([
        "import json",
        "a = mcp_widget_rect(None)",
        "b = mcp_widget_rect(unreal.new_object(unreal.Spacer))",
        "c = unreal.MCPPythonLibrary.get_widget_geometry(None)",
        "print(json.dumps([a['laid_out'], a['has_slate_widget'], a['note'],",
        "                  b['laid_out'], b['has_slate_widget'], bool(b['note']),",
        "                  sorted(a.keys()), c.laid_out]))",
    ])})
    out = json.loads(ran["stdout"].strip().splitlines()[-1])
    assert out[0:3] == [False, False, "no widget (None was passed)"], out
    assert out[3:6] == [False, False, True], out
    assert out[6] == sorted(["laid_out", "has_slate_widget", "local_size", "desired_size", "screen",
                             "has_pie_viewport", "viewport", "viewport_center", "center_in_viewport",
                             "note"]), out
    assert out[7] is False, out


@covers("editor_python_run", "mcp_status")
def test_python_run_timeout_answers_the_caller_and_keeps_the_bridge_answering(mcp):
    """GAP-098. A script that outlives timeout_ms cannot be stopped — but the caller is
    answered, mcp_status keeps answering and names it, later tools are refused at once
    (not queued behind it), and the bridge recovers the moment the script returns.
    Bounded: the script sleeps 6 s in total, whatever happens."""
    script_seconds = 6
    started = time.time()
    try:
        timed_out = mcp.call("editor_python_run", {
            "source": f"import time\ntime.sleep({script_seconds})\nprint('done')",
            "timeout_ms": 1500,
        })
        waited = time.time() - started
        assert timed_out.get("status") == "error", timed_out
        assert timed_out.get("error_code") == "timeout", timed_out
        assert waited < script_seconds, f"the call waited {waited:.1f}s — it was not bounded by timeout_ms"
        result = timed_out.get("result") or {}
        assert result.get("still_running") is True and result.get("command_executed") is True, timed_out

        # mcp_status still answers, from the bridge's own thread, and says what runs.
        status = mcp.expect("mcp_status", {})
        assert status.get("python_in_flight") is True, status
        running = status.get("game_thread_command") or {}
        assert running.get("command") == "editor_python_run" and running.get("abandoned") is True, status

        # A later tool is refused immediately with engine_busy — not run, not hung.
        refused_at = time.time()
        refused = mcp.call("pie_get_state", {})
        assert time.time() - refused_at < 3.0, "the refusal was not immediate"
        assert refused.get("status") == "error" and refused.get("error_code") == "engine_busy", refused
        assert (refused.get("result") or {}).get("command_executed") is False, refused
    finally:
        # Self-cleaning: wait for the script to end (bounded), whatever was asserted.
        deadline = started + script_seconds + 20
        while time.time() < deadline:
            status = mcp.call("mcp_status", {})
            if (status.get("result") or {}).get("game_thread_command") is None:
                break
            time.sleep(0.5)

    status = mcp.expect("mcp_status", {})
    assert status.get("game_thread_command") is None and status.get("python_in_flight") is False, status
    # ...and the bridge runs commands again.
    again = mcp.expect("editor_python_run", {"source": "print(6 * 7)"})
    assert again["stdout"].strip() == "42", again
    assert_ready(mcp)


# ── GAP-085 / GAP-088: editor map + modal state in mcp_status / pie_get_state ─

@covers("pie_get_state", "level_inspect")
def test_editor_map_is_reported_and_matches_the_loaded_level(mcp):
    state = mcp.expect("pie_get_state", {})
    assert isinstance(state.get("editor_map"), str) and state["editor_map"], state
    assert isinstance(state.get("editor_map_dirty"), bool), state
    status = mcp.expect("mcp_status", {})
    assert status.get("editor_map") == state["editor_map"], (status, state)
    assert status.get("protocol", 0) >= 2 and status.get("pid", 0) > 0, status


@covers("editor_modal_dismiss")
def test_modal_state_is_reported_and_dismiss_is_a_noop_without_a_dialog(mcp):
    status = mcp.expect("mcp_status", {})
    assert status["modal_dialog"] == {"active": False}, status
    resp = mcp.expect("editor_modal_dismiss", {"close": True})
    assert resp.get("dismissed") is False, resp
    bad = mcp.call("editor_modal_dismiss", {})
    assert bad.get("error_code") == "invalid_argument", bad
    assert_ready(mcp)


# ── GAP-086: collapsed / macro graphs ────────────────────────────────────────

@covers("bp_list_graphs", "bp_inspect")
def test_graphs_carry_guids_and_open_by_guid(mcp, guard_bp):
    listed = mcp.expect("bp_list_graphs", {"blueprint_path": guard_bp})
    graphs = listed["graphs"]
    assert listed["graph_count"] == len(graphs) and graphs, listed
    event_graph = next(g for g in graphs if g["name"] == "EventGraph")
    assert event_graph["category"] == "ubergraph" and event_graph["graph_guid"], event_graph

    by_guid = mcp.expect("bp_inspect", {
        "blueprint_path": guard_bp, "graph_guid": event_graph["graph_guid"], "detail": "summary",
    })
    assert by_guid["graph_name"] == "EventGraph", by_guid
    # A name that differs only by case / surrounding whitespace resolves when unique.
    loose = mcp.expect("bp_inspect", {"blueprint_path": guard_bp, "graph_name": " eventgraph ", "detail": "summary"})
    assert loose["graph_guid"] == event_graph["graph_guid"], loose
    missing = mcp.call("bp_inspect", {"blueprint_path": guard_bp, "graph_guid": "00000000000000000000000000000001"})
    assert missing.get("error_code") == "node_not_found", missing


@covers("bp_read")
def test_bp_read_lists_macros_and_collapsed_graphs(mcp, guard_bp):
    content = mcp.expect("bp_read", {"blueprint_path": guard_bp})
    assert isinstance(content.get("macros"), list), content
    assert isinstance(content.get("collapsed_graphs"), list), content


# ── GAP-089: effective variable default ──────────────────────────────────────

@covers("bp_get_variable_details", "bp_set_default_value")
def test_variable_details_report_the_effective_cdo_default(mcp, guard_bp):
    """Arrange through bp_set_default_value (writes the class default object),
    observe through bp_get_variable_details (a different primitive)."""
    mcp.expect("bp_set_default_value", {"blueprint_name": guard_bp, "property": "Speed", "value": 123.5})
    details = mcp.expect("bp_get_variable_details", {"blueprint_path": guard_bp, "variable_name": "Speed"})
    var = details["variable"]
    assert var["default_source"] == "cdo", var
    assert abs(float(var["default_value"]) - 123.5) < 1e-3, var
    # The declaration's own literal was not touched by the CDO write — and says so.
    assert var["description_default"] in ("", "0", "0.0", "0.000000"), var
    assert var["defaults_differ"] is True, var
