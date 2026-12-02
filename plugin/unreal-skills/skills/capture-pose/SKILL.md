---
name: capture-pose
description: >
  Turn a human-framed editor viewport into a reproducible, automated IN-GAME screenshot. The human
  positions the level-editor camera on whatever they want to see; this records that exact pose
  (location/rotation/FOV/aspect) and reproduces it inside the running game (PIE) through the real game
  render path — no character driving, no camera flying — saving the shot so any later run can re-capture
  the identical view with zero human input. This is the sanctioned way to build the "fixed capture rig"
  that agent-observed testing doctrine requires (docs/TESTING.md in the harness repo) before any screenshot-based visual validation. Use when someone
  says "capture this view", "record my camera", "snapshot this framing in-game", "set up a repeatable
  shot of X", "make a capture rig for this", or "I framed it — grab it in the game". Pairs with
  /visual-critique for judging the captured frame (against a reference image or a written spec).
---

# capture-pose

You **cannot** play Unreal, and you must never hand-fly the PIE camera to a spot and screenshot it (that
is verboten — see CLAUDE.md). This skill is the alternative: a human — who *can* frame a shot — points the
editor viewport at the subject, and you turn that into a **deterministic, reproducible in-game capture**.

The split of labor is the whole point:
- **The human supplies the spatial judgment** — what to look at, from where, how framed. Once.
- **You supply the reproducibility** — record the pose as data, reproduce it in-game on demand forever.

## The two primitives this is built on
- **`editor_viewport_get_camera`** — reads the active *perspective* level-viewport pose: `location`,
  `rotation`, `fov`, `aspect`, `ortho`, `viewport_size`. This is the *record* step.
- **`pie_capture_from_pose`** — inside a live PIE session, puts a rig camera at a given pose+FOV, points
  the player's view at it (instant, no navigation), **verifies against the engine's record of the drawn
  frame that the viewport really rendered from that pose**, screenshots the game viewport, then restores.
  This is the *reproduce in-game* step. Returns `result.path` (status `captured`) plus `requested_pose`,
  `rendered_pose`, `pose_error` and `pose_verified`. If the pose was not rendered it fails (`engine_busy`)
  and writes no image — it does not return some other view. Needs plugin protocol 4 (an older plugin
  binary is refused: it captured from the world origin whatever was asked).

Why in-game and not just the editor viewport: the editor viewport and the running game **render
differently** (e.g. a glossy floor reads near-black in the editor viewport but bright in PIE, reflection
captures differ, exposure/post differ). "What it actually looks like in the game" only comes from PIE.

## Record a new shot (human-in-the-loop)

1. **Ask the human to frame it.** Tell them to position the level-editor *perspective* viewport on the
   subject and click in that viewport so it's the active one, then confirm. (If they're in an ortho
   view, ask them to switch to perspective — `ortho:true` in the read means FOV is meaningless.)
2. **Record the pose:** call `editor_viewport_get_camera`. If `ortho` is true, stop and ask them to
   reframe in a perspective viewport. Otherwise keep `location`, `rotation`, `fov`, `aspect`.
3. **Name + persist the shot.** Ask for a short shot name if not given. Write it to
   `projects/<game>/captures/<name>.json` (create the dir; it lives inside the gitignored game project):
   ```json
   {
     "name": "<slug>",
     "description": "<what this shot is for>",
     "location": { "x": 0, "y": 0, "z": 0 },
     "rotation": { "pitch": 0, "yaw": 0, "roll": 0 },
     "fov": 90,
     "aspect": 1.78,
     "map": "/Game/Maps/<Level>",
     "created": "<YYYY-MM-DD>"
   }
   ```
   (Determine `<game>` from the active project / `UNREAL_PROJECT_ROOT`; record the current level in `map`
   so a replay can load the right map.)
4. **Reproduce it in-game.** Acquire the PIE lease and start PIE: call `pie_start` (load `map` if it
   isn't already open). Respect the lease — `pie_busy` with a queue position is **not** a failure; re-call
   to hold your place (CLAUDE.md "PIE is leased"). Then call `pie_capture_from_pose` with the recorded
   `location`/`rotation`/`fov`/`aspect`. Read `result.path`.
5. **Confirm the rig works** (the "make sure we can capture that same view" step):
   - Verify `result.status == "captured"` and the file exists.
   - **Check the pose that was rendered** — a metadata assertion, no vision needed:
     `result.pose_verified == true`, `result.rendered_pose.location` / `.rotation` equal to the recorded
     pose (`result.pose_error.location_units` ≤ 1, `.rotation_degrees` ≤ 0.1). If `rendered_pose` is not
     the pose you recorded, stop: the rig is not reproducing the view, whatever the picture looks like.
   - **Show the captured in-game frame to the user.**
   - **Objective framing check:** also grab the human's editor framing with
     `editor_window_screenshot {viewport:true}`, then run **/visual-critique** (IMAGE mode) with the editor shot as
     `--reference` and the in-game capture as `--render`, using
     `--focus "composition, framing, camera angle, which subject is centered and at what scale"` and
     `--context "image 1 is the editor viewport and image 2 is the in-game PIE render of the SAME camera
     pose; lighting, exposure, reflections and post WILL differ and must NOT be penalized — judge ONLY
     whether the same subject is framed the same way"`. A high framing score = the rig reproduces the
     view. (Don't expect a high *overall* match — the renders legitimately differ in look; you're
     checking framing parity, not art parity.)
   - If framing is off, the usual cause is an aspect mismatch (the game window aspect ≠ the editor
     viewport aspect). Re-run `pie_capture_from_pose` passing the recorded `aspect` (it letterboxes the
     capture to match) — this is already in step 4, but call it out if you skipped it.
6. **Clean up.** If you started PIE solely for this, `pie_stop` (releases the lease). Leave it running
   only if the user is mid-session.

The saved JSON is now the source of truth for that shot. Report the shot name, its file, and the captured
image path.

## Replay a saved shot (no human needed)

This is the payoff — any later run reproduces the exact view deterministically:
1. Read `projects/<game>/captures/<name>.json`.
2. `pie_start` (load its `map` if needed; respect the lease).
3. `pie_capture_from_pose` with the stored `location`/`rotation`/`fov`/`aspect` → `result.path`.
4. Hand the image to **/visual-critique** to judge it — IMAGE mode (against a reference image) or SPEC
   mode (against a written spec) — and/or show it to the user. `pie_stop` if you started PIE.

Use this to gate an iteration loop: change the art/material/scene → replay the shot → judge → repeat,
with the framing held perfectly constant across every iteration.

## Measuring render cost at a saved shot

A saved pose is also the fixed camera a GPU measurement needs. `editor_gpu_sample` takes the same
`location` / `rotation` / `fov` (PIE only): it parks the view there through `pie_capture_from_pose`
(`restore:false`, window path — the image it writes is the record of what was measured), samples N frames,
and hands the view back. For "does change X cost more", run interleaved samples with and without X at the
same pose and pass their ids to `editor_gpu_compare`. Settings and limits: harness USAGE §2.17 "GPU
profiling".

## Foot-guns
- **Perspective only.** An ortho viewport has no meaningful FOV; the reproduction will be wrong. Reframe.
- **Pass `aspect`.** Without it the capture fills the game window's aspect, which usually differs from the
  editor viewport → different vertical framing. Passing the recorded aspect letterboxes to match exactly.
- **Minimized or on another desktop: the capture goes offscreen — without the UI.** With the PIE window
  visible, `pie_capture_from_pose` grabs the window (scene + HUD + Slate/UMG, `render_path:"window"`).
  With plugin protocol 6, `render:"auto"` (the default) renders OFFSCREEN when the window is minimized,
  cloaked on another virtual desktop or too small: the same pose, post-processing and HUD canvas, but
  **no Slate/UMG layer** (`ui_layer_included:false`, `render_path:"offscreen"`). Check those fields
  before judging a frame: if the UI matters, pass `require_ui:true` (refused instead of going offscreen)
  and keep the window un-minimized — behind other windows is fine. `width`/`height` set the offscreen
  size. Unattended passes (the editor minimized while the owner works) rely on this — USAGE §1.15.
  Protocol 5 and older refuse a minimized window (`engine_busy`, no file).
- **Pass the pose as objects.** `location {x,y,z}`, `rotation {pitch,yaw,roll}` — exactly what
  `editor_viewport_get_camera` returns. A pose in any other shape is rejected, never defaulted.
- **`restore:false` holds the view.** The view stays on the rig camera, enforced every tick, until a
  later call with `restore:true` (which hands the view back to what the game was viewing) or `pie_stop`.
  Don't leave a session parked by accident: the player cannot see through its own camera meanwhile.
- **The frame is the game's frame.** HUD/UMG and the game's post-processing are in the picture (that is
  the point); camera shakes/modifiers are not, and "owner no see" meshes follow the rig camera.
- **It's a rig, not a playtest.** This captures a *fixed* pose. It does not — and must not — drive a
  character or fly a camera. That's the entire reason it exists.
- **Don't trust a stale pose after the world moves.** If the subject actor was moved/rebaked since you
  recorded the shot, the framing is stale — re-record. (Measure the live editor, per CLAUDE.md.)
