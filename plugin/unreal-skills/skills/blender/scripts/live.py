"""Run once on startup of a dedicated GUI. Never change normal startup preferences."""

import socket
import sys

import addon_utils
import bpy

bpy.context.window_manager["harness_session"] = sys.argv[sys.argv.index("--") + 1]

with socket.socket() as probe:
    try:
        probe.bind(("127.0.0.1", 9876))
    except OSError as exc:
        raise RuntimeError("Port 9876 busy. Identify the existing Blender before proceeding.") from exc
if not addon_utils.enable("blender_mcp", default_set=False, persistent=False):
    raise RuntimeError("Install the matching Blender MCP add-on first. See the blender skill.")
