"""Fab domain, online half — fab_login_status / fab_remote_* (plugin protocol 19), driven
through the real MCP server and, for the download's own refusals, the raw bridge.

These tests NEVER sign in, never download, and never request a manifest. They hold whether
or not the owner has a Fab session in the editor under test:

  * fab_login_status is the oracle: it must describe the session without any token-shaped
    field, and the remote tools must agree with it — feature_disabled with nothing sent when
    there is no session; a well-formed read-only answer when there is one;
  * fab_remote_download's refusals that come before any network work (bad ids, a relative or
    non-empty destination) are checked on the wire, where they do not depend on a session;
  * an unknown job id is asset_not_found.
"""

import json

import pytest

from harness.coverage import covers
from harness.ops import assert_ready, rejected

TOKEN_KEYS = ("token", "access_token", "auth_token", "authorization", "bearer")


def _protocol(mcp) -> int:
    return int(mcp.expect("mcp_status", {}).get("protocol") or 1)


@pytest.fixture
def needs_protocol_19(mcp):
    if _protocol(mcp) < 19:
        pytest.skip("the loaded editor plugin predates the fab_remote_* commands (protocol 19)")


@pytest.fixture
def login(mcp, needs_protocol_19):
    return mcp.expect("fab_login_status", {})


def _no_token_fields(obj) -> None:
    text = json.dumps(obj).lower()
    for key in TOKEN_KEYS:
        assert f'"{key}"' not in text, obj
    assert "eg1~" not in text and "bearer " not in text, obj


@covers("fab_login_status")
def test_login_status_describes_the_session_without_the_token(mcp, login):
    for key in ("fab_plugin_loaded", "production_environment", "custom_token_configured", "logged_in"):
        assert isinstance(login.get(key), bool), login
    assert isinstance(login.get("eos_signed_in_accounts"), (int, float)), login
    if login["logged_in"]:
        assert login["fab_plugin_loaded"] and login["production_environment"], login
        assert not login["custom_token_configured"], login
    else:
        assert login.get("reason"), login
        assert "Fab.Login" in login.get("owner_action", ""), login
    _no_token_fields(login)
    assert_ready(mcp)


@covers("fab_remote_library_list")
def test_library_list_agrees_with_the_session(mcp, login):
    if not login["logged_in"]:
        env = rejected(mcp, "fab_remote_library_list", {"count": 1})
        assert env.get("error_code") == "feature_disabled", env
        _no_token_fields(env)
        return
    page = mcp.expect("fab_remote_library_list", {"count": 2})
    assert isinstance(page.get("listings"), list) and page.get("page_entries", 0) <= 2, page
    for entry in page["listings"]:
        assert "project_versions" in entry and "local" in entry, entry
    _no_token_fields(page)


@covers("fab_remote_asset_detail")
def test_asset_detail_of_an_unknown_listing(mcp, login):
    env = rejected(mcp, "fab_remote_asset_detail", {"listing_uid": "zzzzzzzz-no-such-listing", "max_pages": 1})
    expected = "asset_not_found" if login["logged_in"] else "feature_disabled"
    assert env.get("error_code") == expected, env
    _no_token_fields(env)


@covers("fab_remote_download")
def test_download_refuses_before_any_network_work(bridge, mcp, login, tmp_path):
    ids = {"listing_uid": "abcdef12", "asset_id": "abcdef12", "artifact_id": "a1", "namespace": "n1"}
    # A relative destination.
    env = bridge.command("fab_remote_download", {**ids, "dest_dir": "relative/dir", "dry_run": True})
    assert env.get("status") == "error" and env.get("error_code") == "invalid_path", env
    # A non-empty destination is never written over.
    (tmp_path / "keep.txt").write_text("x")
    env = bridge.command("fab_remote_download", {**ids, "dest_dir": str(tmp_path), "dry_run": True})
    assert env.get("status") == "error" and env.get("error_code") == "name_collision", env
    assert (tmp_path / "keep.txt").read_text() == "x"
    # An id with characters outside the allowed set.
    env = bridge.command("fab_remote_download", {**ids, "artifact_id": "../x", "dest_dir": str(tmp_path / "new"), "dry_run": True})
    assert env.get("status") == "error" and env.get("error_code") == "invalid_argument", env
    assert not (tmp_path / "new").exists()
    # Through the server, without a session the lookup itself is refused.
    if not login["logged_in"]:
        env = rejected(mcp, "fab_remote_download", {"listing_uid": "abcdef12"})
        assert env.get("error_code") == "feature_disabled", env
    assert_ready(mcp)


@covers("fab_remote_job_status")
def test_job_status_of_an_unknown_job(mcp, needs_protocol_19):
    env = rejected(mcp, "fab_remote_job_status", {"job_id": "no-such-job"})
    assert env.get("error_code") == "asset_not_found", env
