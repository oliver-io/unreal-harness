"""Blueprint domain — create an asset, mutate its graph/components/variables,
read the state back. Driven through the real MCP server (the `mcp` fixture calls
tools by name; the tool layer maps kwargs→bridge params, etc.).

Self-contained: needs no imported content. A module-scoped sample Blueprint is
created once under the test namespace and reused; the session-end disk wipe
(Content/__MCPTest__) cleans it up.

Pattern for every test: arrange prerequisite state -> dispatch the op (raises on
a non-success envelope) -> assert the resulting state via a read/inspect op.
"""

import re

import pytest

from harness import config
from harness.coverage import covers
from harness.ops import ensure_absent

NS = "/Game/__MCPTest__/blueprint"
SAMPLE = f"{NS}/BP_Sample"


@pytest.fixture(scope="module")
def sample_bp(_mcp_client):
    """Create one Actor Blueprint for the whole module and compile it."""
    ensure_absent(_mcp_client, SAMPLE)
    _mcp_client.expect("bp_create_blueprint", {"name": SAMPLE, "parent_class": "Actor"})
    _mcp_client.expect("bp_compile", {"blueprint_name": SAMPLE})
    return SAMPLE


@covers("bp_create_blueprint", "asset_save")
def test_create_blueprint_writes_uasset_on_disk(mcp):
    path = f"{NS}/BP_Created"
    ensure_absent(mcp, path)
    result = mcp.expect("bp_create_blueprint", {"name": path, "parent_class": "Actor"})
    assert result.get("success") is True
    # State assertion (per the spec's "expect a new uasset on disk where we asked"):
    # save it, then the package file must exist at the mapped Content path.
    mcp.expect("asset_save", {"asset_paths": [path]})
    disk = config.uasset_disk_path(path)
    assert disk.is_file(), f"expected {disk} to exist after create+save"


def _generated_class_has_function(mcp, bp_path: str, function_name: str) -> bool:
    """Independent readback for bp_compile: does the GENERATED class carry a
    UFunction of this name? The function subobject's path is
    `<pkg>.<Name>_C:<Function>` — it exists only after a real kismet compile
    (bp_add_custom_event marks the BP structurally modified, which regenerates
    the SKELETON class only). Observed via the sanctioned py console hatch."""
    name = bp_path.rsplit("/", 1)[-1]
    probe = mcp.expect("editor_console_exec", {"command": (
        "py import unreal; "
        f"f = unreal.find_object(None, '{bp_path}.{name}_C:{function_name}'); "
        "print('MCPTEST_FN=' + ('present' if f else 'absent'))"
    )})
    m = re.search(r"MCPTEST_FN=(\w+)", probe.get("output", ""))
    assert m, probe
    return m.group(1) == "present"


@covers("bp_compile")
def test_compile_blueprint(mcp):
    """bp_compile must actually recompile the generated class — not just return
    success. Arrange: a custom event added via bp_add_custom_event exists only
    on the graph/skeleton (no full compile). Observe: the generated class gains
    the event's UFunction only after bp_compile (py-hatch find_object probe)."""
    path = f"{NS}/BP_CompileProbe"
    ensure_absent(mcp, path)
    try:
        mcp.expect("bp_create_blueprint", {"name": path, "parent_class": "Actor"})
        mcp.expect("bp_compile", {"blueprint_name": path})
        mcp.expect("bp_add_custom_event", {
            "blueprint_name": path,
            "event_name": "MCPCompileProbeEvent",
        })
        # Before the compile under test: graph node exists, generated class
        # does NOT yet carry the function (proves the observation is not vacuous).
        assert not _generated_class_has_function(mcp, path, "MCPCompileProbeEvent")

        result = mcp.expect("bp_compile", {"blueprint_name": path})
        assert result.get("compiled") is True, result

        # Independent readback: the freshly compiled generated class now
        # exposes the event as a UFunction.
        assert _generated_class_has_function(mcp, path, "MCPCompileProbeEvent")
    finally:
        ensure_absent(mcp, path)


@covers("bp_brief")
def test_bp_brief(mcp, sample_bp):
    result = mcp.expect("bp_brief", {"bp_path": sample_bp})
    # Concrete known fields (not just "non-empty dict"): the parent class path
    # resolves to Actor and the ubergraph is listed by its real name.
    assert "Actor" in str(result.get("parent_class", "")), result
    graph_names = [g.get("name") for g in result.get("graphs", [])]
    assert "EventGraph" in graph_names, result
    assert isinstance(result.get("variables_count"), (int, float)), result


@covers("bp_get_parent_class")
def test_bp_get_parent_class(mcp, sample_bp):
    result = mcp.expect("bp_get_parent_class", {"bp_path": sample_bp})
    # Parent was Actor; the reported parent class should mention it.
    blob = str(result).lower()
    assert "actor" in blob, result


@covers("bp_read")
def test_read_blueprint_content(mcp, sample_bp):
    result = mcp.expect("bp_read", {"blueprint_path": sample_bp})
    # Concrete known fields: the parent class and the asset's own name.
    assert result.get("parent_class") == "Actor", result
    assert result.get("blueprint_name") == "BP_Sample", result


@covers("bp_list_graphs")
def test_list_blueprint_graphs(mcp, sample_bp):
    result = mcp.expect("bp_list_graphs", {"blueprint_path": sample_bp})
    # Concrete known fields: parent class + the ubergraph entry by name/category.
    assert result.get("parent_class") == "Actor", result
    graphs = result.get("graphs", [])
    event_graph = next((g for g in graphs if g.get("name") == "EventGraph"), None)
    assert event_graph is not None, result
    assert event_graph.get("category") == "ubergraph", event_graph


@covers("bp_add_component", "bp_list_components")
def test_add_component_then_list(mcp, sample_bp):
    mcp.expect("bp_add_component", {
        "blueprint_name": sample_bp,
        "component_type": "StaticMeshComponent",
        "component_name": "MCPTestMesh",
    })
    mcp.expect("bp_compile", {"blueprint_name": sample_bp})
    comps = mcp.expect("bp_list_components", {"bp_path": sample_bp})
    blob = str(comps)
    assert "MCPTestMesh" in blob, comps


@covers("bp_create_variable")
def test_create_variable_then_read(mcp, sample_bp):
    mcp.expect("bp_create_variable", {
        "blueprint_name": sample_bp,
        "variable_name": "MCPTestHealth",
        "variable_type": "float",
    })
    mcp.expect("bp_compile", {"blueprint_name": sample_bp})
    content = mcp.expect("bp_read", {"blueprint_path": sample_bp})
    assert "MCPTestHealth" in str(content), content


def _component_overrides(mcp, bp_path: str, component: str) -> dict:
    """Independent readback: bp_read's archetype-diff override list for one SCS
    component template. Returns {property_name: override_entry}."""
    content = mcp.expect("bp_read", {
        "blueprint_path": bp_path,
        "include_event_graph": False,
        "include_functions": False,
        "include_variables": False,
        "include_component_properties": True,
    })
    comp = next(c for c in content["components"] if c["name"] == component)
    return {o["name"]: o for o in comp.get("property_overrides", [])}


@covers("bp_set_component_property")
def test_set_component_property_then_read_back(mcp):
    """Write a component-template UPROPERTY, then prove the value landed via
    bp_read's archetype-diff overrides (a different read primitive), not the
    setter's echo."""
    path = f"{NS}/BP_CompProp"
    ensure_absent(mcp, path)
    try:
        mcp.expect("bp_create_blueprint", {"name": path, "parent_class": "Actor"})
        mcp.expect("bp_add_component", {
            "blueprint_name": path,
            "component_type": "StaticMeshComponent",
            "component_name": "PropMesh",
        })
        mcp.expect("bp_set_component_property", {
            "blueprint_name": path,
            "component_name": "PropMesh",
            "property": "BoundsScale",
            "value": 3.5,
        })
        overrides = _component_overrides(mcp, path, "PropMesh")
        assert "BoundsScale" in overrides, overrides
        entry = overrides["BoundsScale"]
        assert float(entry["value"]) == pytest.approx(3.5), entry
        # The archetype default is 1.0 — proves this is a real template override.
        assert float(entry["archetype_value"]) == pytest.approx(1.0), entry
    finally:
        ensure_absent(mcp, path)


@covers("bp_set_component_property", "bp_add_component")
def test_component_property_fname_and_name_array(mcp):
    """GAP-072: an FName property and a TArray<FName> property are settable on a
    component template — both through bp_add_component.component_properties and
    through bp_set_component_property — and land as real template overrides
    (observed via bp_read's archetype diff, not the setter's echo)."""
    path = f"{NS}/BP_CompName"
    ensure_absent(mcp, path)
    try:
        mcp.expect("bp_create_blueprint", {"name": path, "parent_class": "Actor"})
        added = mcp.expect("bp_add_component", {
            "blueprint_name": path,
            "component_type": "AudioComponent",
            "component_name": "NameAudio",
            "component_properties": {"AutoAttachSocketName": "MCP_SocketA"},
        })
        assert not added.get("property_errors"), added
        overrides = _component_overrides(mcp, path, "NameAudio")
        assert "AutoAttachSocketName" in overrides, overrides
        assert str(overrides["AutoAttachSocketName"]["value"]) == "MCP_SocketA", overrides

        mcp.expect("bp_set_component_property", {
            "blueprint_name": path,
            "component_name": "NameAudio",
            "property": "AutoAttachSocketName",
            "value": "MCP_SocketB",
        })
        mcp.expect("bp_set_component_property", {
            "blueprint_name": path,
            "component_name": "NameAudio",
            "property": "ComponentTags",
            "value": ["MCP_TagOne", "MCP_TagTwo"],
        })
        overrides = _component_overrides(mcp, path, "NameAudio")
        assert str(overrides["AutoAttachSocketName"]["value"]) == "MCP_SocketB", overrides
        assert "ComponentTags" in overrides, overrides
        tags_blob = str(overrides["ComponentTags"]["value"])
        assert "MCP_TagOne" in tags_blob and "MCP_TagTwo" in tags_blob, overrides
    finally:
        ensure_absent(mcp, path)


@covers("bp_set_component_property", "bp_list_components")
def test_inherited_component_property_overrides_child_not_parent(mcp):
    """GAP-073: setting a property on a component the Blueprint only INHERITS
    creates an override template on the child and leaves the parent Blueprint's
    template untouched. bp_list_components marks the component as inherited and,
    after the write, as overridden."""
    parent = f"{NS}/BP_InhParent"
    child = f"{NS}/BP_InhChild"
    ensure_absent(mcp, child)
    ensure_absent(mcp, parent)
    try:
        mcp.expect("bp_create_blueprint", {"name": parent, "parent_class": "Actor"})
        mcp.expect("bp_add_component", {
            "blueprint_name": parent,
            "component_type": "StaticMeshComponent",
            "component_name": "ParentMesh",
        })
        mcp.expect("bp_compile", {"blueprint_name": parent})
        mcp.expect("bp_create_blueprint", {
            "name": child,
            "parent_class": f"{parent}.BP_InhParent_C",
        })
        mcp.expect("bp_compile", {"blueprint_name": child})

        def listed(bp):
            comps = mcp.expect("bp_list_components", {"bp_path": bp})["components"]
            return {c["name"]: c for c in comps}

        before = listed(child)
        assert before["ParentMesh"]["inherited"] is True, before
        assert before["ParentMesh"]["origin"] == "inherited_blueprint", before
        assert before["ParentMesh"]["has_override"] is False, before
        assert listed(parent)["ParentMesh"]["inherited"] is False

        result = mcp.expect("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 4.25,
        })
        assert result.get("origin") == "inherited_blueprint", result
        assert result.get("created_override") is True, result

        # Independent observations: the child now holds an override record...
        assert listed(child)["ParentMesh"]["has_override"] is True
        # ...and the PARENT's own template still has the class default.
        assert "BoundsScale" not in _component_overrides(mcp, parent, "ParentMesh")

        # A second write reuses the override instead of creating another.
        again = mcp.expect("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 2.0,
        })
        assert again.get("created_override") is False, again

        # A rejected write on a not-yet-overridden component leaves no record.
        mcp.expect("bp_add_component", {
            "blueprint_name": parent,
            "component_type": "StaticMeshComponent",
            "component_name": "ParentMesh2",
        })
        mcp.expect("bp_compile", {"blueprint_name": parent})
        mcp.expect("bp_compile", {"blueprint_name": child})
        bad = mcp.call("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh2",
            "property": "NoSuchProperty_MCP",
            "value": 1,
        })
        assert bad.get("status") == "error", bad
        assert listed(child)["ParentMesh2"]["has_override"] is False
    finally:
        ensure_absent(mcp, child)
        ensure_absent(mcp, parent)


@covers("bp_set_component_property", "bp_list_components")
def test_component_property_dry_run_previews_and_changes_nothing(mcp):
    """GAP-101: dry_run on bp_set_component_property reports where the write
    would land (own template / a NEW override on an inherited component), the
    value before and after, and whether anything would change — and leaves no
    override record and no changed value behind. Observed through
    bp_list_components (has_override) and bp_read (the template's overrides)."""
    parent = f"{NS}/BP_DryParent"
    child = f"{NS}/BP_DryChild"
    ensure_absent(mcp, child)
    ensure_absent(mcp, parent)
    try:
        mcp.expect("bp_create_blueprint", {"name": parent, "parent_class": "Actor"})
        mcp.expect("bp_add_component", {
            "blueprint_name": parent,
            "component_type": "StaticMeshComponent",
            "component_name": "ParentMesh",
        })
        mcp.expect("bp_compile", {"blueprint_name": parent})
        mcp.expect("bp_create_blueprint", {
            "name": child,
            "parent_class": f"{parent}.BP_DryParent_C",
        })
        mcp.expect("bp_compile", {"blueprint_name": child})

        def has_override(bp):
            comps = mcp.expect("bp_list_components", {"bp_path": bp})["components"]
            return {c["name"]: c for c in comps}["ParentMesh"].get("has_override")

        # Inherited component, no override yet: the write WOULD create one.
        preview = mcp.expect("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 4.25,
            "dry_run": True,
        })
        assert preview.get("dry_run") is True, preview
        assert preview.get("set") is False, preview
        assert preview.get("origin") == "inherited_blueprint", preview
        assert preview.get("inherited") is True, preview
        assert preview.get("has_override") is False, preview
        assert preview.get("would_create_override") is True, preview
        assert preview.get("write_target") == "override_template", preview
        assert preview.get("would_change") is True, preview
        # GAP-110: template_path is where the write lands (this child's generated class),
        # source_template_path the parent's template it reads from today.
        assert preview.get("source_template_path") != preview.get("template_path"), preview
        assert "_GEN_VARIABLE" in preview.get("source_template_path", ""), preview
        assert float(preview["before"]) == pytest.approx(1.0), preview
        assert float(preview["after"]) == pytest.approx(4.25), preview
        changed = preview["diff"]["properties_changed"]
        assert len(changed) == 1 and changed[0]["prop"] == "BoundsScale", preview
        # ...and did not: no override record, parent template untouched.
        assert has_override(child) is False
        assert "BoundsScale" not in _component_overrides(mcp, parent, "ParentMesh")

        # Own component: lands on the Blueprint's own template, no override involved.
        own = mcp.expect("bp_set_component_property", {
            "blueprint_name": parent,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 2.5,
            "dry_run": True,
        })
        assert own.get("origin") == "blueprint", own
        assert own.get("would_create_override") is False, own
        assert own.get("write_target") == "own_template", own
        assert "BoundsScale" not in _component_overrides(mcp, parent, "ParentMesh")

        # Setting the value it already has: nothing would change.
        same = mcp.expect("bp_set_component_property", {
            "blueprint_name": parent,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 1.0,
            "dry_run": True,
        })
        assert same.get("would_change") is False, same
        assert same["diff"]["properties_changed"] == [], same

        # A write that would fail is reported as the real call would report it.
        bad = mcp.call("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh",
            "property": "NoSuchProperty_MCP",
            "value": 1,
            "dry_run": True,
        })
        assert bad.get("status") == "error", bad
        assert bad.get("error_code") == "invalid_argument", bad
        assert has_override(child) is False

        # The real call after the preview does what the preview said.
        real = mcp.expect("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 4.25,
        })
        assert real.get("created_override") is True, real
        assert real.get("template_path") == preview.get("template_path"), (preview, real)
        assert has_override(child) is True
        after = mcp.expect("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "ParentMesh",
            "property": "BoundsScale",
            "value": 4.25,
            "dry_run": True,
        })
        assert after.get("has_override") is True, after
        assert after.get("would_create_override") is False, after
        assert after.get("would_change") is False, after
    finally:
        ensure_absent(mcp, child)
        ensure_absent(mcp, parent)


@covers("bp_set_component_property", "bp_list_components")
def test_component_property_dry_run_on_blueprint_class_override_template(mcp):
    """GAP-103: dry_run on an inherited component whose class is a BLUEPRINT
    component class, and whose child already holds an override template, killed
    the editor (the preview duplicated the override template; the copy kept
    RF_InheritableComponentTemplate in the transient package and the engine's
    deferred-initializer path dereferenced a null owner class). Mirrors the live
    repro: grand-parent declares the component, the child edits a Blueprint
    variable whose name contains a space. The preview must answer, report
    before/after, and change nothing (observed by a second dry run and by
    bp_list_components)."""
    comp_class = f"{NS}/BP_DryRespawnComp"
    grand = f"{NS}/BP_DryGrand"
    parent = f"{NS}/BP_DryMid"
    child = f"{NS}/BP_DryLeaf"
    prop = "Does Respawn"
    for path in (child, parent, grand, comp_class):
        ensure_absent(mcp, path)
    try:
        mcp.expect("bp_create_blueprint", {"name": comp_class, "parent_class": "ActorComponent"})
        mcp.expect("bp_create_variable", {
            "blueprint_name": comp_class,
            "variable_name": prop,
            "variable_type": "bool",
            "default_value": True,
        })
        mcp.expect("bp_compile", {"blueprint_name": comp_class})

        mcp.expect("bp_create_blueprint", {"name": grand, "parent_class": "Actor"})
        mcp.expect("bp_add_component", {
            "blueprint_name": grand,
            "component_type": f"{comp_class}.BP_DryRespawnComp_C",
            "component_name": "RespawnComp",
        })
        mcp.expect("bp_compile", {"blueprint_name": grand})
        mcp.expect("bp_create_blueprint", {"name": parent, "parent_class": f"{grand}.BP_DryGrand_C"})
        mcp.expect("bp_compile", {"blueprint_name": parent})
        mcp.expect("bp_create_blueprint", {"name": child, "parent_class": f"{parent}.BP_DryMid_C"})
        mcp.expect("bp_compile", {"blueprint_name": child})

        def comp_entry(bp):
            comps = mcp.expect("bp_list_components", {"bp_path": bp})["components"]
            return {c["name"]: c for c in comps}["RespawnComp"]

        def preview(value):
            return mcp.expect("bp_set_component_property", {
                "blueprint_name": child,
                "component_name": "RespawnComp",
                "property": prop,
                "value": value,
                "dry_run": True,
            })

        # No override yet: the inherited (grand-parent) template is previewed.
        first = preview(False)
        assert first.get("origin") == "inherited_blueprint", first
        assert first.get("has_override") is False, first
        assert first.get("would_create_override") is True, first
        assert first.get("before") == "True" and first.get("after") == "False", first
        assert comp_entry(child).get("has_override") is False

        # Create the override for real (a different value), then preview ON it —
        # the exact shape that crashed.
        real = mcp.expect("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "RespawnComp",
            "property": prop,
            "value": False,
        })
        assert real.get("created_override") is True, real
        assert comp_entry(child).get("has_override") is True

        on_override = preview(True)
        assert on_override.get("dry_run") is True and on_override.get("set") is False, on_override
        assert on_override.get("has_override") is True, on_override
        assert on_override.get("would_create_override") is False, on_override
        assert on_override.get("write_target") == "override_template", on_override
        assert on_override.get("before") == "False" and on_override.get("after") == "True", on_override
        assert on_override.get("would_change") is True, on_override
        changed = on_override["diff"]["properties_changed"]
        assert len(changed) == 1 and changed[0]["prop"] == prop, on_override

        # ...and changed nothing: the override still holds False.
        again = preview(False)
        assert again.get("before") == "False", again
        assert again.get("would_change") is False, again

        # A failing write on the override template is reported, not crashed on.
        bad = mcp.call("bp_set_component_property", {
            "blueprint_name": child,
            "component_name": "RespawnComp",
            "property": "NoSuchProperty_MCP",
            "value": 1,
            "dry_run": True,
        })
        assert bad.get("status") == "error", bad
        assert bad.get("error_code") == "invalid_argument", bad
    finally:
        for path in (child, parent, grand, comp_class):
            ensure_absent(mcp, path)


@covers("bp_set_component_transform")
def test_set_component_transform_then_read_back(mcp):
    """Set the relative transform on a component template, then read the
    RelativeLocation/Rotation/Scale3D overrides back through bp_read."""
    path = f"{NS}/BP_CompXform"
    ensure_absent(mcp, path)
    try:
        mcp.expect("bp_create_blueprint", {"name": path, "parent_class": "Actor"})
        mcp.expect("bp_add_component", {
            "blueprint_name": path,
            "component_type": "StaticMeshComponent",
            "component_name": "XformMesh",
        })
        mcp.expect("bp_set_component_transform", {
            "blueprint_name": path,
            "component_name": "XformMesh",
            "location": [10.0, 20.0, 30.0],
            "rotation": [0.0, 90.0, 0.0],
            "scale": [2.0, 2.0, 2.0],
        })
        overrides = _component_overrides(mcp, path, "XformMesh")
        # Values are the engine's on-disk export text, e.g. "(X=10.000000,...)".
        assert overrides["RelativeLocation"]["value"] == \
            "(X=10.000000,Y=20.000000,Z=30.000000)", overrides
        assert "Yaw=90.000000" in overrides["RelativeRotation"]["value"], overrides
        assert overrides["RelativeScale3D"]["value"] == \
            "(X=2.000000,Y=2.000000,Z=2.000000)", overrides
    finally:
        ensure_absent(mcp, path)


@covers("bp_set_class_replication")
def test_set_class_replication_observed_on_spawned_instance(mcp):
    """Flip bReplicates/bAlwaysRelevant on the Blueprint CDO, then observe the
    flags on a FRESHLY SPAWNED instance of the generated class via
    actor_set_property's dry-run diff (its `before` field re-exports the live
    property by reflection and never mutates) — an independent readback.
    reflection_class_properties can't resolve BP generated classes (its
    FindFirstObject uses ExactClass, which excludes UBlueprintGeneratedClass),
    so the spawned-instance read is the observation path."""
    path = f"{NS}/BP_ClassRepl"
    actor_name = "MCPTest_BP_ClassRepl"
    ensure_absent(mcp, path)
    try:
        mcp.expect("bp_create_blueprint", {"name": path, "parent_class": "Actor"})
        mcp.expect("bp_compile", {"blueprint_name": path})
        result = mcp.expect("bp_set_class_replication", {
            "blueprint_name": path,
            "replicates": True,
            "always_relevant": True,
        })
        assert result.get("success") is True, result

        # Observe: a new instance initializes from the mutated CDO.
        try:
            mcp.command("actor_delete", {"name": actor_name})
        except Exception:
            pass
        mcp.expect("actor_spawn", {
            "class_path": f"{path}.BP_ClassRepl_C",
            "name": actor_name,
        })
        for prop in ("bReplicates", "bAlwaysRelevant"):
            probe = mcp.expect("actor_set_property", {
                "name": actor_name,
                "property": prop,
                "value": True,
                "dry_run": True,
            })
            before = probe["diff"]["properties_changed"][0]["before"]
            assert before == "True", f"{prop}: {probe}"
    finally:
        try:
            mcp.command("actor_delete", {"name": actor_name})
        except Exception:
            pass
        ensure_absent(mcp, path)


@covers("bp_create_variable")
def test_create_variable_dry_run_does_not_mutate(mcp, sample_bp):
    result = mcp.expect("bp_create_variable", {
        "blueprint_name": sample_bp,
        "variable_name": "ShouldNotExist",
        "variable_type": "bool",
        "dry_run": True,
    })
    assert result.get("dry_run") is True
    # The dry-run diff must describe the would-be variable...
    added = result.get("diff", {}).get("variables_added", [])
    assert added and added[0].get("variable_name") == "ShouldNotExist", result
    # ...and the variable must be ABSENT — proved via an independent read.
    content = mcp.expect("bp_read", {"blueprint_path": sample_bp})
    names = [v.get("name") for v in content.get("variables", [])]
    assert "ShouldNotExist" not in names, names


@covers("reflection_class_properties", "bp_get_variable_details")
def test_reflection_reads_blueprint_class_and_inherited_bp_variables(mcp):
    """GAP-111: reflection_class_properties resolves a Blueprint-generated class by its
    short `_C` name and by its full class path (both answered class_not_loaded:
    the ExactClass lookup never matches a UBlueprintGeneratedClass), and with
    include_inherited lists the PARENT Blueprint's variable. bp_get_variable_details
    on the child (own variables only) refuses with a hint naming the parent."""
    parent = f"{NS}/BP_ReflParent"
    child = f"{NS}/BP_ReflChild"
    ensure_absent(mcp, child)
    ensure_absent(mcp, parent)
    try:
        mcp.expect("bp_create_blueprint", {"name": parent, "parent_class": "Actor"})
        mcp.expect("bp_create_variable", {
            "blueprint_name": parent,
            "variable_name": "MCPReflInheritedVar",
            "variable_type": "float",
        })
        mcp.expect("bp_compile", {"blueprint_name": parent})
        mcp.expect("bp_create_blueprint", {
            "name": child,
            "parent_class": f"{parent}.BP_ReflParent_C",
        })
        mcp.expect("bp_compile", {"blueprint_name": child})

        child_class_path = f"{child}.BP_ReflChild_C"
        for class_name in ("BP_ReflChild_C", child_class_path):
            result = mcp.expect("reflection_class_properties", {
                "class_name": class_name,
                "include_inherited": True,
            })
            assert result.get("class_path") == child_class_path, result
            props = {p["name"]: p for p in result.get("properties", [])}
            assert "MCPReflInheritedVar" in props, sorted(props)
            assert props["MCPReflInheritedVar"]["declared_in"] == f"{parent}.BP_ReflParent_C", props

        # Own-only: the child declares nothing, so the parent's variable is absent.
        own = mcp.expect("reflection_class_properties", {
            "class_name": child_class_path,
            "include_inherited": False,
        })
        assert "MCPReflInheritedVar" not in [p["name"] for p in own.get("properties", [])], own

        bad = mcp.call("bp_get_variable_details", {
            "blueprint_path": child,
            "variable_name": "MCPReflInheritedVar",
        })
        assert bad.get("status") == "error", bad
        assert bad.get("error_code") == "variable_not_found", bad
        assert parent in str(bad), bad
    finally:
        ensure_absent(mcp, child)
        ensure_absent(mcp, parent)
