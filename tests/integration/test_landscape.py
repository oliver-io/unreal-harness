"""Landscape read-only ops: landscape_inspect / landscape_list_layers /
landscape_read_heightmap (``MCPLandscapeCommands.cpp``).

Arrange strategy — a BARE ``ALandscape`` spawned through the typed
``actor_spawn`` primitive (``/Script/Landscape.Landscape``). A bare proxy has
no landscape components, which is exactly what the harness can arrange:
neither the typed surface nor the UE 5.7 Python API can create landscape
COMPONENTS (``unreal.LandscapeProxy`` only exposes
``landscape_import_heightmap_from_render_target``, which requires components
to already exist). That still yields real, observable contracts:

- ``landscape_inspect``: full positive path — enumeration + find-by-name of a
  live ``ALandscapeProxy`` (class label, transform, quad config).
- ``landscape_list_layers``: success path — a component-less landscape has no
  ``ULandscapeInfo`` and therefore an empty paint-layer set.
- ``landscape_read_heightmap``: the two documented error gates — unknown
  actor (``actor_not_found``) and no-components (``invalid_argument``).

DEFERRED (see docs/loops/tests/TASKS.md): the value-bearing heightmap /
assigned-paint-layer positive paths (known raw heights, height_stats, layer
assignments) need a component-bearing landscape, which no arrange primitive
can build today. (2026-12-13: landscape_create_from_heightmap now can — the
value-bearing heightmap path is the fixture-gated round trip at the end of
this module, GAP-136.)

HAZARD — why the spawn-based tests are launch-mode only (fixture editor).
Deleting a bare spawned ``ALandscape`` arms a DELAYED editor crash (UE 5.7
engine bug, crashed the shared editor 2026-07-02 — see docs/BUGS.md "Bare
ALandscape spawn+delete"): ``ALandscapeProxy::PostRegisterAllComponents``
registers the proxy with ``ULandscapeSubsystem`` unconditionally, but
``UnregisterAllComponents`` skips the whole unregister when ``LandscapeGuid``
is invalid — and a bare-spawned landscape never gets a valid guid. The stale
``LandscapeActors`` entry is nulled by the next GC and dereferenced without a
null check in ``ULandscapeSubsystem::Tick`` (LandscapeSubsystem.cpp:794),
killing the editor minutes after the test finished. The level itself shows
zero residue (which is what the original probe measured) — the residue is in
the subsystem. So the spawn-based tests skip under ``--ue-attach`` and run
only against a disposable fixture editor, where a delayed crash costs nothing
shared. The unknown-name negative tests never spawn and always run.
"""

import pytest

from harness.coverage import covers

LANDSCAPE_CLASS = "/Script/Landscape.Landscape"
ACTOR = "MCPTest_Landscape"
MISSING = "MCPTest_NoSuchLandscape"
# Far corner: irrelevant to a component-less landscape, but keeps the marker
# actor away from anything real in a shared attached level.
SPAWN_LOC = {"x": 100000.0, "y": 100000.0, "z": -10000.0}


@pytest.fixture
def landscape_actor(mcp, request):
    """One bare ALandscape, always deleted afterward. LAUNCH MODE ONLY.

    The teardown delete is the trigger of the delayed
    ULandscapeSubsystem::Tick crash described in the module docstring, so
    this arrange is forbidden against a shared attached editor.

    Yields ``(fname, label)``: after a same-name delete the FName stays
    reserved until GC, so a respawn can come back suffixed (``_0``) while the
    editor LABEL stays clean — handlers match either but echo the label."""
    if request.config.getoption("--ue-attach"):
        pytest.skip(
            "bare-Landscape spawn+delete arms a delayed ULandscapeSubsystem::Tick "
            "null-deref crash (UE 5.7 engine bug, docs/BUGS.md) — unsafe against a "
            "shared attached editor; runs in launch (fixture-editor) mode only"
        )
    try:
        mcp.call("actor_delete", {"name": ACTOR})  # idempotent re-runs
    except Exception:
        pass
    spawned = mcp.expect("actor_spawn", {
        "class_path": LANDSCAPE_CLASS,
        "name": ACTOR,
        "location": SPAWN_LOC,
    })
    name = spawned["actor"]["name"]
    label = spawned["actor"]["label"]
    try:
        yield name, label
    finally:
        try:
            mcp.call("actor_delete", {"name": name})
        except Exception:
            pass


@covers("landscape_inspect")
def test_landscape_inspect_reports_spawned_landscape(mcp, landscape_actor):
    """Find-by-name must return exactly the spawned proxy with its class label
    and the transform the (different) arrange primitive gave it."""
    name, label = landscape_actor
    result = mcp.expect("landscape_inspect", {"actor_name": name})
    assert result["count"] == 1, result
    entry = result["landscapes"][0]
    assert entry["name"] == label            # handler echoes the actor label
    assert entry["internal_name"] == name
    assert entry["class"] == "Landscape"
    assert abs(entry["location"]["x"] - SPAWN_LOC["x"]) <= 1.0
    assert abs(entry["location"]["z"] - SPAWN_LOC["z"]) <= 1.0
    # A bare proxy has no components: quad config is zeroed, no extent block.
    assert entry["component_size_quads"] == 0
    assert "extent_quads" not in entry

    # Enumeration (no actor_name) must include it. >= tolerates a shared
    # attached level that genuinely contains other landscapes.
    listing = mcp.expect("landscape_inspect")
    assert listing["count"] >= 1
    assert label in [e["name"] for e in listing["landscapes"]]


@covers("landscape_inspect")
def test_landscape_inspect_unknown_name_is_actor_not_found(mcp):
    """A non-empty actor_name never falls back to 'first landscape' — a bogus
    name must fail actor_not_found regardless of level content."""
    resp = mcp.call("landscape_inspect", {"actor_name": MISSING})
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "actor_not_found", resp


@covers("landscape_list_layers")
def test_landscape_list_layers_component_less_landscape_is_empty(mcp, landscape_actor):
    """Success path: the op resolves the proxy and reports its paint-layer set
    — empty for a component-less landscape (no ULandscapeInfo layers)."""
    name, label = landscape_actor
    result = mcp.expect("landscape_list_layers", {"actor_name": name})
    assert result["actor"] == label          # handler echoes the actor label
    assert result["count"] == 0, result
    assert result["layers"] == []


@covers("landscape_list_layers")
def test_landscape_list_layers_unknown_name_is_actor_not_found(mcp):
    resp = mcp.call("landscape_list_layers", {"actor_name": MISSING})
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "actor_not_found", resp


@covers("landscape_read_heightmap")
def test_landscape_read_heightmap_component_less_landscape_is_invalid_argument(
        mcp, landscape_actor):
    """The no-ULandscapeInfo gate: a resolved landscape without loaded
    components must refuse with invalid_argument (documented contract), not
    crash or return an empty grid."""
    name, _label = landscape_actor
    resp = mcp.call("landscape_read_heightmap", {"actor_name": name})
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "invalid_argument", resp
    assert "ULandscapeInfo" in str(resp.get("error", "")), resp


@covers("landscape_read_heightmap")
def test_landscape_read_heightmap_unknown_name_is_actor_not_found(mcp):
    resp = mcp.call("landscape_read_heightmap", {"actor_name": MISSING})
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "actor_not_found", resp


# ── Authoring: landscape_create_from_heightmap + landscape_delete (GAP-136) ──
# Parity twin of src/server/test/integration/landscape_authoring.test.ts.
# The create goes through ALandscapeProxy::Import, which sets a valid guid, so
# its delete does not arm the bare-spawn crash above. The round trip still runs
# in launch (fixture-editor) mode only: it adds and removes real level actors.
# A headless (-nullrhi) editor refuses every create first with feature_disabled
# (the edit-layer merge never runs without a renderer); the negatives accept
# that refusal as that editor's answer.

AUTHOR_LABEL = "MCPTest_LandscapeAuthoring"
N = 8  # 8 vertices = 7 quads = quads_per_section 7, one section, one component
AUTHOR_LOC = {"x": 200000.0, "y": 200000.0, "z": -20000.0}
HEIGHTS = [32768 + (i % N) * 128 + (i // N) * 16 for i in range(N * N)]
VISIBILITY = [255 if i in (9, 10) else 0 for i in range(N * N)]
AUTHOR_BASE = {"label": AUTHOR_LABEL, "width": N, "height": N,
               "heights": HEIGHTS, "location": AUTHOR_LOC}


def _headless(resp):
    return (resp.get("status") == "error"
            and resp.get("error_code") == "feature_disabled"
            and "nullrhi" in str(resp.get("error", "")))


@covers("landscape_delete")
def test_landscape_delete_unknown_name_is_actor_not_found(mcp):
    for dry_run in (True, False):
        resp = mcp.call("landscape_delete", {"actor_name": MISSING, "dry_run": dry_run})
        assert resp.get("status") == "error", resp
        assert resp.get("error_code") == "actor_not_found", resp


@covers("landscape_create_from_heightmap")
def test_landscape_create_dry_run_reports_the_plan(mcp):
    resp = mcp.call("landscape_create_from_heightmap",
                    {**AUTHOR_BASE, "visibility": VISIBILITY, "dry_run": True})
    if _headless(resp):
        return
    assert resp.get("status") == "success", resp
    plan = resp["result"]["diff"]["actors_added"][0]
    assert plan["label"] == AUTHOR_LABEL
    assert (plan["quads_per_section"], plan["sections_per_component"]) == (7, 1)
    assert (plan["components_x"], plan["components_y"]) == (1, 1)
    assert plan["hole_vertices"] == 2
    assert (plan["raw_min"], plan["raw_max"]) == (min(HEIGHTS), max(HEIGHTS))
    listing = mcp.expect("landscape_inspect")
    assert AUTHOR_LABEL not in [e["name"] for e in listing.get("landscapes", [])]


@covers("landscape_create_from_heightmap")
def test_landscape_create_refuses_a_grid_that_fits_no_layout(mcp):
    resp = mcp.call("landscape_create_from_heightmap",
                    {**AUTHOR_BASE, "width": 10, "height": 10,
                     "heights": [32768] * 100, "dry_run": True})
    if _headless(resp):
        return
    assert resp.get("status") == "error", resp
    assert resp.get("error_code") == "invalid_argument", resp
    assert "15x15" in str(resp.get("error_hint", "")), resp


@covers("landscape_create_from_heightmap", "landscape_delete")
def test_landscape_create_read_back_delete_round_trip(mcp, request):
    if request.config.getoption("--ue-attach"):
        pytest.skip("adds and removes real level actors — fixture-editor (launch) mode only")
    leftover = mcp.call("landscape_delete", {"actor_name": AUTHOR_LABEL})
    assert leftover.get("status") == "success" or leftover.get("error_code") == "actor_not_found", leftover

    created = mcp.expect("landscape_create_from_heightmap", {**AUTHOR_BASE, "visibility": VISIBILITY})
    try:
        assert created["created"] is True, created
        assert created["actor"] == AUTHOR_LABEL
        assert created["landscape_components"] == 1
        assert created["readback"]["matches"] is True, created["readback"]

        read = mcp.expect("landscape_read_heightmap",
                          {"actor_name": AUTHOR_LABEL, "include_samples": True})
        assert read["samples"] == HEIGHTS

        dry = mcp.call("landscape_delete", {"actor_name": AUTHOR_LABEL, "dry_run": True})
        assert dry.get("status") == "success", dry
        roles = [(a["role"], a["label"]) for a in dry["result"]["diff"]["actors_removed"]]
        assert ("landscape", AUTHOR_LABEL) in roles, roles
    finally:
        deleted = mcp.call("landscape_delete", {"actor_name": AUTHOR_LABEL})
    assert deleted.get("status") == "success", deleted
    assert deleted["result"]["still_registered_with_subsystem"] == []
    assert deleted["result"]["remaining_proxies_with_guid"] == 0
    assert deleted["result"]["landscape_info_remaining"] is False
    after = mcp.call("landscape_inspect", {"actor_name": AUTHOR_LABEL})
    assert after.get("error_code") == "actor_not_found", after
