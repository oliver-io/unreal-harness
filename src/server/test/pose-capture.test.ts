/**
 * pie_capture_from_pose — the server/plugin contract, pinned.
 *
 * The defect this guards against (live, twice): the tool returned
 * `status: captured` for every request while the picture was always taken from
 * the WORLD ORIGIN. Cause: the server sends the pose as objects
 * (`location {x,y,z}`, `rotation {pitch,yaw,roll}`) and the C++ handler read them
 * with an array-only parser that answers a zero vector for anything else. The
 * handler's own "verification" compared the rendered camera against that same
 * parsed zero, so it passed.
 *
 * What is pinned here (no editor needed):
 *   1. the wire shape — objects, exactly what editor_viewport_get_camera returns;
 *   2. the C++ handler parses that shape itself and does not use the array-only
 *      readers; an unreadable pose is an error;
 *   3. the C++ verification reads the engine's record of the DRAWN frame, not the
 *      camera cache the handler writes;
 *   4. a plugin binary that predates the fix is refused instead of being asked for
 *      a picture it will take from the origin;
 *   5. the result fields the tool description promises are the ones the C++ writes.
 *
 * The behaviour itself (pixels follow the pose) needs a rendering editor:
 * tests/skills/test_capture_pose_framing.py.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";

const registry = buildRegistry();
const COMMANDS = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands");
/**
 * The implementation's CODE — the handler file plus the files it is split into —
 * with whole-line comments dropped, so prose about the engine is not matched.
 */
const POSE_CPP = [
  "MCPAutomationCommands_PoseCapture.cpp",
  "MCPPoseCapture_Deferred.cpp",
  "MCPPoseCapture_Rig.cpp",
  "MCPPoseCapture_Offscreen.cpp",
]
  .map((file) => readFileSync(join(COMMANDS, file), "utf8"))
  .join("\n")
  .split("\n")
  .filter((line) => !line.trim().startsWith("//"))
  .join("\n");
const AUTOMATION_CPP = readFileSync(join(COMMANDS, "MCPAutomationCommands.cpp"), "utf8");
const STATE_H = readFileSync(
  join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP/Public/MCPEditorState.h"),
  "utf8",
);

function fakeConn(protocol?: number) {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") {
        const result: Record<string, unknown> = { ready: true };
        if (protocol !== undefined) result.protocol = protocol;
        return { status: "success", result };
      }
      sent.push({ command, params });
      return { status: "success", result: { status: "captured" } };
    },
  };
  return { conn, sent };
}

async function run(raw: Record<string, unknown>, conn: ReturnType<typeof fakeConn>["conn"]): Promise<any> {
  const def = registry.get("pie_capture_from_pose") as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

const POSE = {
  location: { x: -1600, y: -1300, z: 900 },
  rotation: { pitch: -89, yaw: 0, roll: 0 },
};

describe("pie_capture_from_pose wire contract", () => {
  test("the pose travels as {x,y,z} / {pitch,yaw,roll} objects, untouched", async () => {
    const { conn, sent } = fakeConn(PLUGIN_PROTOCOL.renderedPoseCapture);
    await run({ ...POSE, fov: 75, aspect: 1.5, restore: false, filename: "shot" }, conn);
    expect(sent).toEqual([
      {
        command: "pie_capture_from_pose",
        params: { ...POSE, fov: 75, aspect: 1.5, restore: false, filename: "shot" },
      },
    ]);
  });

  test("restore defaults to true and optional fields are omitted", async () => {
    const { conn, sent } = fakeConn(PLUGIN_PROTOCOL.renderedPoseCapture);
    await run(POSE, conn);
    expect(sent[0]!.params).toEqual({ ...POSE, restore: true });
  });

  test("a pose that is not the declared shape never reaches the editor", async () => {
    const { conn, sent } = fakeConn(PLUGIN_PROTOCOL.renderedPoseCapture);
    const cases: Record<string, unknown>[] = [
      { location: [-1600, -1300, 900], rotation: POSE.rotation }, // array where an object is declared
      { location: { x: 1, y: 2 }, rotation: POSE.rotation }, // missing z
      { location: POSE.location, rotation: { pitch: -89, yaw: 0 } }, // missing roll
      { location: POSE.location }, // no rotation
      { location: { x: "1", y: 2, z: 3 }, rotation: POSE.rotation }, // string number
      { ...POSE, fov: 0 },
      { ...POSE, fov: 180 },
      { ...POSE, position: POSE.location }, // undeclared key
    ];
    for (const raw of cases) {
      const refused = await run(raw, conn);
      expect(refused.status).toBe("error");
      expect(refused.error_code).toBe("invalid_params");
    }
    expect(sent).toEqual([]);
  });

  test("a plugin that predates the fix is refused, not asked for a picture of the origin", async () => {
    for (const oldProtocol of [undefined, 2, 3]) {
      const { conn, sent } = fakeConn(oldProtocol);
      const refused = await run(POSE, conn);
      expect(refused.status).toBe("error");
      expect(refused.error_code).toBe("feature_disabled");
      expect(sent).toEqual([]);
    }
  });
});

describe("pie_capture_from_pose C++ handler (source contract)", () => {
  test("it lives in the pose-capture file, and only there", () => {
    expect(POSE_CPP).toContain("FMCPAutomationCommands::HandleCaptureFromPose(");
    expect(AUTOMATION_CPP).not.toContain("FMCPAutomationCommands::HandleCaptureFromPose(");
  });

  test("it parses the object shape itself and never the array-only readers", () => {
    // The array-only readers return a zero vector for an object — the original bug.
    expect(POSE_CPP).not.toContain("GetVectorFromJson");
    expect(POSE_CPP).not.toContain("GetRotatorFromJson");
    expect(POSE_CPP).toMatch(
      /ReadTriple\(Params, TEXT\("location"\), TEXT\("x"\), TEXT\("y"\), TEXT\("z"\)/,
    );
    expect(POSE_CPP).toMatch(
      /ReadTriple\(Params, TEXT\("rotation"\), TEXT\("pitch"\), TEXT\("yaw"\), TEXT\("roll"\)/,
    );
    // An unreadable pose is an invalid_argument error.
    const parseAt = POSE_CPP.indexOf('ReadTriple(Params, TEXT("location")');
    const afterParse = POSE_CPP.slice(parseAt, parseAt + 900);
    expect(afterParse).toContain("EMCPErrorCode::InvalidArgument");
  });

  test("it verifies against the frame the viewport drew, not the cache it wrote", () => {
    // UGameViewportClient::Draw appends each drawn view to this record.
    expect(POSE_CPP).toContain("World->CachedViewInfoRenderedLastFrame");
    // The grab decision must not read the camera cache back.
    expect(POSE_CPP).not.toContain("GetCameraCacheView()");
    // The file is only written after the verified branch.
    const grabAt = POSE_CPP.indexOf("MCPCaptureGameViewportToFile(TempPath,");
    expect(grabAt).toBeGreaterThan(0);
    const guard = POSE_CPP.lastIndexOf("if (bVerified)", grabAt);
    expect(guard).toBeGreaterThan(0);
    expect(grabAt - guard).toBeLessThan(900);
  });

  // GAP-100: with the PIE window MINIMIZED the engine kept writing its rendered-view
  // record (right pose, ~1-pixel viewport), the pose check passed, and a 1x1 PNG was
  // written and reported as `captured, pose_verified true`.
  test("a frame only counts when the viewport is usable (not minimized, not degenerate)", () => {
    expect(POSE_CPP).toContain("Window->IsWindowMinimized()");
    expect(POSE_CPP).toMatch(
      /State\.bUsable = State\.bHasViewport && !State\.bMinimized &&\s*State\.Size\.X >= MinUsableViewportPixels && State\.Size\.Y >= MinUsableViewportPixels;/,
    );
    // The WINDOW path counts a frame only while the viewport is usable; the offscreen
    // path draws into a target of at least MinUsableViewportPixels by construction.
    expect(POSE_CPP).toContain("bool bDrawUsable = Viewport.bUsable;");
    expect(POSE_CPP).toMatch(
      /Pending->VerifiedFrames = \(bPoseMatches && bDrawUsable\) \? Pending->VerifiedFrames \+ 1 : 0;/,
    );
    const INTERNAL_H = readFileSync(
      join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP", "Private", "Commands", "MCPPoseCapture_Internal.h"),
      "utf8",
    );
    const floor = Number(INTERNAL_H.match(/constexpr int32 MinUsableViewportPixels = (\d+);/)![1]);
    expect(floor).toBeGreaterThanOrEqual(16);
    // The handler refuses up front too, before the view is touched.
    const early = POSE_CPP.indexOf("Nothing was captured and no image was written.");
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(POSE_CPP.indexOf("PC->SetViewTargetWithBlend(Cam, 0.0f);"));
  });

  test("the image is grabbed to a temporary file and only a good one reaches the output path", () => {
    // Grab → temp file; details handed over; then move into place or report failure.
    const temp = POSE_CPP.indexOf('Pending->FullPath + TEXT(".capturing")');
    const grab = POSE_CPP.indexOf("MCPCaptureGameViewportToFile(TempPath, MinUsableViewportPixels, ImageSize, GrabProblem)");
    const details = POSE_CPP.indexOf("MCPEditorState::ReportCaptureDetails(Pending->FullPath, Details);");
    const move = POSE_CPP.indexOf("PlatformFile.MoveFile(*Pending->FullPath, *TempPath)");
    expect(temp).toBeGreaterThan(0);
    expect(grab).toBeGreaterThan(temp);
    expect(details).toBeGreaterThan(grab);
    expect(move).toBeGreaterThan(details);
    // Nothing else writes the output path.
    expect(POSE_CPP).not.toContain("MCPCaptureGameViewportToFile(Pending->FullPath");

    // The grab itself refuses a minimized window and a degenerate image before saving.
    const AUTOMATION_CPP = readFileSync(
      join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP", "Private", "Commands", "MCPAutomationCommands.cpp"),
      "utf8",
    );
    const fn = AUTOMATION_CPP.slice(
      AUTOMATION_CPP.indexOf("bool MCPCaptureGameViewportToFile(const FString& FullPath, int32 MinDimension, FIntPoint& OutSize, FString& OutProblem)"),
    );
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    expect(body).toContain("::IsIconic(Hwnd)");
    const sizeGuard = body.indexOf("if (SaveWidth < MinDimension || SaveHeight < MinDimension)");
    const save = body.indexOf("FFileHelper::SaveArrayToFile");
    expect(sizeGuard).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(sizeGuard);
  });

  test("it records the game's view target only when the view is not on a rig camera", () => {
    expect(POSE_CPP).toMatch(/if \(CurrentViewTarget && !IsRigCamera\(CurrentViewTarget\)\)/);
    expect(POSE_CPP).toContain("ResolveRestoreTarget");
  });

  test("the result fields the description promises are the ones the handler writes", () => {
    const description = registry.get("pie_capture_from_pose")!.description;
    for (const field of [
      "requested_pose",
      "rendered_pose",
      "pose_error",
      "pose_verified",
      "viewport_size",
      "view_target_before",
      "view_target_restored_to",
      "parked",
      "horizontal_fov",
      "location_units",
      "rotation_degrees",
      "fov_degrees",
    ]) {
      expect(description).toContain(field);
      expect(POSE_CPP).toContain(`TEXT("${field}")`);
    }
    // The unconditional claim the old handler made is gone.
    expect(POSE_CPP).not.toContain('TEXT("pose_enforced")');
  });

  test("the plugin protocol level matches what the server requires", () => {
    const level = Number(STATE_H.match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.renderedPoseCapture);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.waitBudget);
  });
});
