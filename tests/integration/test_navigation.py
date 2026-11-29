"""Navigation domain — read-only navmesh queries (navigation_inspect,
navigation_project_point, navigation_find_path), driven through the real MCP
server against the editor world.

The fixture project's level may or may not have a built navmesh, and building
one is not something a test should guess at (a NavMeshBoundsVolume spawned by
class has no brush geometry). So the tests arrange nothing and assert what must
hold EITHER way, observed through a different primitive each time:

  * navigation_inspect is the oracle for "what is there" (has_navmesh,
    nav_data[], bounds);
  * the two query tools must agree with it — feature_disabled when there is no
    nav data, well-formed and self-consistent answers when there is;
  * a point that inspect's own bounds say is far outside every navmesh must
    come back off the navmesh, and a point the projection returned must project
    onto itself.

Malformed input is the caller's error whatever the world holds, and
world:"pie" without PIE is not_in_pie — never a silent editor-world answer.
"""

import pytest

from harness.coverage import covers
from harness.mcp_client import MCPToolError
from harness.ops import assert_ready


def _rejected(mcp, tool, arguments):
    """A call expected to be refused; returns the error envelope either way
    (a schema refusal is raised by the client as MCPToolError)."""
    try:
        return mcp.call(tool, arguments)
    except MCPToolError as err:
        assert isinstance(err.payload, dict), err.payload
        return err.payload


@pytest.fixture(scope="module")
def nav(_mcp_client):
    """navigation_inspect of the editor world — the oracle the other tests read."""
    return _mcp_client.expect("navigation_inspect", {"world": "editor"})


@covers("navigation_inspect")
def test_navigation_inspect_describes_the_world(mcp, nav):
    assert nav.get("world_type") == "editor", nav
    assert nav.get("world_name"), nav
    assert isinstance(nav.get("has_navigation_system"), bool), nav
    assert isinstance(nav.get("build_in_progress"), bool), nav
    nav_data = nav.get("nav_data")
    assert isinstance(nav_data, list), nav
    assert nav.get("nav_data_count") == len(nav_data), nav
    assert nav.get("bounds_volume_count") == len(nav.get("bounds_volumes", [])), nav
    # has_navmesh is exactly "some nav data has geometry".
    assert nav.get("has_navmesh") == any(d.get("has_geometry") for d in nav_data), nav
    for entry in nav_data:
        assert entry.get("name") and entry.get("class"), entry
        assert entry.get("agent_radius", 0) > 0 and entry.get("agent_height", 0) > 0, entry
    if nav_data:
        assert nav.get("default_nav_data") in [d["name"] for d in nav_data], nav
        assert sum(1 for d in nav_data if d.get("is_default")) == 1, nav
    if not nav.get("has_navigation_system"):
        assert nav_data == [] and nav.get("has_navmesh") is False, nav

    # "auto" with PIE stopped is the editor world too.
    auto = mcp.expect("navigation_inspect", {})
    assert auto.get("world_type") == "editor", auto
    assert auto.get("nav_data_count") == nav.get("nav_data_count"), auto
    assert_ready(mcp)


@covers("navigation_inspect", "navigation_project_point", "navigation_find_path")
def test_navigation_world_pie_requires_pie(mcp):
    """world:'pie' with PIE stopped is not_in_pie for all three — never an
    answer from the editor world."""
    calls = [
        ("navigation_inspect", {"world": "pie"}),
        ("navigation_project_point", {"world": "pie", "points": [{"x": 0, "y": 0, "z": 0}]}),
        ("navigation_find_path", {"world": "pie", "start": {"x": 0, "y": 0, "z": 0}, "end": {"x": 100, "y": 0, "z": 0}}),
    ]
    for tool, args in calls:
        resp = mcp.call(tool, args)
        assert resp.get("status") == "error", (tool, resp)
        assert resp.get("error_code") == "not_in_pie", (tool, resp)


@covers("navigation_project_point", "navigation_find_path")
def test_navigation_queries_reject_malformed_input(mcp):
    assert _rejected(mcp, "navigation_project_point", {"points": []}).get("error_code") == "invalid_params"
    assert _rejected(mcp, "navigation_project_point", {"points": [{"x": 1, "y": 2}]}).get("error_code") == "invalid_params"
    assert _rejected(mcp, "navigation_find_path", {"start": {"x": 0, "y": 0, "z": 0}}).get("error_code") == "invalid_params"
    assert _rejected(mcp, "navigation_find_path", {
        "start": {"x": 0, "y": 0, "z": 0}, "end": {"x": 1, "y": 0, "z": 0}, "world": "moon",
    }).get("error_code") == "invalid_params"
    assert_ready(mcp)


@covers("navigation_project_point", "navigation_find_path", "navigation_inspect")
def test_navigation_queries_agree_with_inspect(mcp, nav):
    origin = {"x": 0.0, "y": 0.0, "z": 0.0}
    far = {"x": 9.0e6, "y": 9.0e6, "z": 9.0e6}  # outside any level

    if nav.get("nav_data_count", 0) == 0:
        # Nothing to query: both tools say so explicitly instead of answering "off the navmesh".
        projected = mcp.call("navigation_project_point", {"world": "editor", "points": [origin]})
        assert projected.get("status") == "error", projected
        assert projected.get("error_code") == "feature_disabled", projected
        path = mcp.call("navigation_find_path", {"world": "editor", "start": origin, "end": far})
        assert path.get("status") == "error", path
        assert path.get("error_code") == "feature_disabled", path
        return

    # A known-bad agent name is the caller's error.
    bad_agent = mcp.call("navigation_project_point", {
        "world": "editor", "points": [origin], "agent": "MCP_NoSuchAgent"})
    assert bad_agent.get("error_code") == "invalid_argument", bad_agent

    # Candidate points: the centre of each nav data's bounds, plus one far outside.
    candidates = [origin]
    for entry in nav["nav_data"]:
        bounds = entry.get("bounds")
        if bounds:
            candidates.append({k: (bounds["min"][k] + bounds["max"][k]) / 2.0 for k in ("x", "y", "z")})
    points = candidates + [far]
    generous = {"x": 5000.0, "y": 5000.0, "z": 5000.0}
    result = mcp.expect("navigation_project_point", {"world": "editor", "points": points, "extent": generous})
    assert result.get("world_type") == "editor", result
    assert result.get("point_count") == len(points), result
    rows = result.get("results")
    assert len(rows) == len(points), result
    assert result.get("on_navmesh_count") + result.get("off_navmesh_count") == len(points), result
    assert result.get("on_navmesh_count") == sum(1 for r in rows if r["on_navmesh"]), result
    assert result.get("extent_used") == generous, result
    # The far point is off the navmesh; a navmesh with no geometry holds nothing.
    assert rows[-1]["on_navmesh"] is False and rows[-1]["location"] is None, rows[-1]
    if not nav.get("has_navmesh"):
        assert result.get("on_navmesh_count") == 0, result

    on_mesh = [r["location"] for r in rows if r["on_navmesh"]]
    for row in rows:
        if row["on_navmesh"]:
            assert row["distance"] >= 0.0, row
            assert abs(row["vertical_offset"] - (row["location"]["z"] - row["point"]["z"])) < 0.01, row

    # A point the navmesh returned projects onto itself with a tight extent.
    if on_mesh:
        tight = mcp.expect("navigation_project_point", {
            "world": "editor", "points": [on_mesh[0]], "extent": {"x": 10.0, "y": 10.0, "z": 50.0}})
        again = tight["results"][0]
        assert again["on_navmesh"] is True, tight
        assert again["distance"] < 60.0, tight

    # Path queries: well-formed whatever the answer, and consistent with themselves.
    start = on_mesh[0] if on_mesh else origin
    for goal in ([on_mesh[-1]] if on_mesh else []) + [far]:
        path = mcp.expect("navigation_find_path", {"world": "editor", "start": start, "end": goal})
        assert path.get("path") in ("complete", "partial", "none"), path
        assert path.get("path_found") == (path["path"] != "none"), path
        assert path.get("is_complete") == (path["path"] == "complete"), path
        assert path.get("is_partial") == (path["path"] == "partial"), path
        assert path.get("query_result") in ("success", "fail", "error", "invalid"), path
        if path["path"] == "none":
            assert path.get("length") is None and path.get("point_count") == 0, path
        else:
            assert path.get("point_count") >= 2, path
            assert len(path.get("points", [])) == min(path["point_count"], 2000), path
            assert path.get("length") >= 0.0, path
            if path["path"] == "complete":
                # A walked path is never shorter than the straight line between its ends.
                assert path["length"] >= path["straight_distance"] - 50.0, path
        if goal is far:
            assert path["path"] != "complete", path
            assert path.get("end_on_navmesh") is False, path

        # allow_partial:false never reports a partial path.
        strict = mcp.expect("navigation_find_path", {
            "world": "editor", "start": start, "end": goal, "allow_partial": False, "include_points": False})
        assert strict.get("path") in ("complete", "none"), strict
        assert "points" not in strict, strict
    assert_ready(mcp)
