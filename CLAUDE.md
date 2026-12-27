# CLAUDE.md

**Codex** — see README.md for setup. Read `$unreal-skills:<name>` for a
Claude skill reference like `/automated-tester`. If absent or stale, read
`plugin/unreal-skills/skills/<name>/SKILL.md` directly. Resolve `${CLAUDE_SKILL_DIR}`
to the folder containing the selected SKILL.md. Use Codex's question tool for
AskUserQuestion. Verify the project served by GET /status before editor work.

Working rules for this repo. Terse by design — contracts and depth live in `docs/`:

| Doc | Holds |
|---|---|
| `docs/ARCHITECTURE.md` | The design star — intent, principles, what we hold (§4) and refuse (§5) |
| `docs/USAGE.md` | Every tool contract + foot-gun · C++ author's contract (§3) · build lock (§2.17) · PIE lease (§2.18) · rebuild cycle (§3.6) |
| `docs/TESTING.md` | The agent-observed testing doctrine (`/automated-tester` applies it) |
| `docs/BUGS.md` · `docs/DEBUGGING.md` | Known issues · setup troubleshooting |
| `src/server/README.md` | Server internals, surface modes, result compaction |

## What this is

A **Claude-first harness around Unreal Engine development** — a workbench, not a game or a
library. Two halves talk over TCP:

- **`src/server/`** — MCP server (Bun/TypeScript, `@modelcontextprotocol/sdk`).
  Streamable-http MCP on `127.0.0.1:8765/mcp`; forwards each tool call as JSON to the
  editor on `127.0.0.1:55557`. A few hundred canonical tools (the boot log prints the
  exact `[surface=…, N/M tools advertised]` figure).
- **`src/Plugin/UnrealMCP/`** — UE **Editor** plugin (C++). Listens on `:55557`, runs gates
  (boot → PIE → dry-run), dispatches to a domain handler on the game thread, returns the
  uniform `{status, result, error, error_code, error_hint}` envelope.
  **Wire name == tool name == handler key** — except the legacy wire `command:`
  overrides (`statetree_* → st_*`, USAGE §2.12, plus `bp_add_node →
  add_blueprint_node`) and the parameter-alias layer in `registry/aliases.ts`;
  no other aliasing anywhere.

**The split is the point.** This repo = the harness (server, plugin, skills, tests —
reused across every game). `projects/<Name>/` = the game — gitignored here, owns its own
source control, loads the plugin **by reference** (`AdditionalPluginDirectories` →
`../../src/Plugin`, never copied). `/onboard` wires the engine + a host project;
`/bootstrap` scaffolds or adopts a game.

# VERBOTEN — never "play the game" to validate

**You cannot play Unreal. Stop pretending you can.** Driving PIE like a player — spawn in,
steer to a spot, aim a camera, screenshot, declare a verdict — produces **confident, wrong**
results, and the human pays in reverted good work and iteration built on hallucinated
play-tests. In order of preference:

1. **Deterministic test loop.** The engine arranges the scenario via typed C++ primitives;
   you observe a verifiable piece of state (a value, a transform, a count, a log marker)
   through a *different* read primitive. No character driving, no camera aiming, no twitch
   input. This is `docs/TESTING.md` + `/automated-tester`. Missing primitive? Add it —
   don't substitute play-acting.
2. **No loop achievable? STOP and ask the human to drive PIE** and report back. Asking is
   the professional move; faking a play-test is not.
3. **Visual changes: no screenshot verdict without a fixed capture rig built FIRST** —
   a deterministic pose that frames the subject with zero stateful navigation
   (`/capture-pose`; inside PIE the sanctioned primitive is `pie_capture_from_pose`).
   No rig → no verdict → rule 2.

The bar: **if your "test" steers a character or a camera through space, it is not a test —
it's a guess, and it's verboten.**

## Known-good processes — default to these

- **C++-forward design.** Business logic, state, and math live in C++; Blueprints stay at
  the content/orchestration layer (wiring, assets, tuning). Same shape for AI: the
  StateTree *orchestrates*, C++ *thinks* (`/npc_logic`).
- **Integration-test what you build.** A feature isn't done until it has an agent-observed
  end-to-end test per `docs/TESTING.md` — `/automated-tester` scaffolds the Bun test, the
  `@covers` pytest mirror, and any missing C++ arrange/observe primitive.
- **Use the multi-modal tools instead of guessing.** Measure image geometry with `/see`;
  judge a render against a reference or written spec with `/visual-critique`; capture
  reproducibly with `/capture-pose` or `pie_record_*` + `video_analyze`; reason about
  transforms with `/position`; query large Blueprint/StateTree topology with `/neo4j`;
  check engine foot-guns with `/ue-expert`. Each skill exists so you don't wing it.
- **Extend the harness when a capability is missing and simple.** A typed tool or skill is
  a normal deliverable, not a detour — but read ARCHITECTURE §5 first: convenience
  composites, recipe libraries, undo, and world-building helpers are refused on purpose.

## Design philosophy (`docs/ARCHITECTURE.md` is the star)

- **Granular typed primitives**; composites layer atop them in the server layer
  (grep-able, auditable), never in C++.
- `editor_console_exec` (incl. its `py` path) is a deliberate escape hatch for the trusted
  operator — prefer adding a typed tool, but the hatch covers the long tail.
- **Dry-run is the safety mechanism, not undo** — most mutators accept `dry_run:true` and
  return `result.diff` instead of applying.
- Uniform envelope + a **closed error-code taxonomy**, mirrored C++ ↔ TS
  (`EMCPErrorCode` / `src/server/src/bridge/errors.ts`). Every tool, every error.
- Inspection is deeper than mutation. Single sequenced log (`MCP_Unified.log`).
  Self-hosted, no vendor lock-in.

## Layout

```
src/server/            MCP server (Bun/TS): main.ts · register.ts · bridge/ · registry/
                       domains/ (one module per domain) · disclosure/ · compaction/ · test/
src/Plugin/UnrealMCP/  UE Editor plugin: MCPBridge.cpp (dispatch) · MCPServerRunnable.cpp (TCP)
                       Commands/ (one handler .cpp per domain; MCPCommonUtils.cpp = errors, blocklists)
docs/                  ARCHITECTURE · USAGE · TESTING · BUGS · DEBUGGING · loops/ (standing worklists)
tests/                 pytest parity oracle over a LIVE editor (launches the Bun server)
scripts/               run/stop-server · build/launch/stop-editor · build-coord · find-engine · install-plugins · google/openai-key.sh
plugin/unreal-skills/  the skills plugin (Claude Code plugin: every bundled skill — the
                       harness-operating ones included — + the Unreal→Neo4j ingester and
                       its Neo4j launcher inside skills/neo4j/) — installable into any repo
                       via the root .claude-plugin/marketplace.json
.claude/               settings + hooks only (enables unreal-skills@unreal-harness); no skills live here
projects/              YOUR GAMES (gitignored, self-managing)
```

### Bundled skills

Every skill lives in the **`unreal-skills` plugin** (`plugin/unreal-skills/skills/`) —
the harness-operating ones (`onboard` · `bootstrap` · `automated-tester` · `refactor`)
as well as the portable majority — so this repo and any other load the same package
(`/plugin marketplace add <this repo>` then `/plugin install
unreal-skills@unreal-harness`; this repo enables it in `.claude/settings.json`).
One line each; the SKILL.md is the contract.
Setup: **`/onboard`** (engine + host project,
run first on a fresh clone) · **`/bootstrap`** (scaffold/adopt a game, writes its CLAUDE.md)
· **`/build`** (editor / packaged client / dedicated server). Verification:
**`/automated-tester`** · **`/capture-pose`** · **`/visual-critique`** · **`/video-critique`** · **`/see`**.
Authoring: **`/icon`** · **`/texture`** · **`/gimp-import`** · **`/key-indicator-helper`** ·
**`/progress-video`** (QA screenshots → dev-story montage video).
Blender: **`/blender`** · **`/model`** · **`/model-review`** · **`/model-export`** · **`/rig`**.
Design & docs: **`/architect`** (design specs) · **`/docs`** (taxonomy/reverse/audit doc
system) · **`/refactor`** (behavior-preserving loops: functional/ts/ui/structure).
Advisors: **`/ue-expert`** · **`/position`** · **`/npc_logic`** · **`/networking`** ·
**`/gamelift`**. Analysis: **`/neo4j`**.

## Projects (`projects/`, gitignored)

Each game is independent and self-managing: plugin by reference, its own git (or none),
`Binaries/Intermediate/Saved/DDC/Plugins` ignored within. Doc convention: `GDD.md`
(design) · `PLAN.md` (build log) · `STATUS.md` (**authoritative state — read first when
resuming**). `projects/hoverball/` is the reference example, built entirely through the MCP.

**Bun is the default runtime for non-engine code you author** — services, sites, scripts —
matching the harness itself. Deviate only when a platform genuinely requires another
runtime, and say so.

## Changing things

**Server tool** (`src/server/src/domains/<domain>.ts`): a `ToolDef` via `bridgeTool`
(simple forward) or `defineTool` (custom handler). Zod object input reusing `_schemas.ts`;
the `description` *is* the LLM's guidance — keep it accurate. Name
`{domain}_{verb}(_{modifier})*`, lower_snake_case, full-word domains (`statetree_*`, never
`st_*`). Register in `src/register.ts`; run `bun run lint:names` and `bun run typecheck`.

**C++ command**: handler in the domain `.cpp`, wired into `FMCPBridge::ExecuteCommand`;
errors via `FMCPCommonUtils::CreateErrorResponse(Msg, EMCPErrorCode::…, Hint)`; asset
mutation = `PreEditChange → mutate → PostEditChange → MarkPackageDirty → SaveAsset` (the
handler saves — nothing downstream does it for you; USAGE §1.3 lists the families that don't yet).
New error codes and dry-run/PIE blocklists land on **both** sides (C++ and
`bridge/errors.ts` / `gates.ts`). Files ≤ ~600 LOC. Full contract: `docs/USAGE.md` §3.

Keep `CHANGELOG.md` (server) and `src/Plugin/UnrealMCP/CHANGELOG.md` (plugin) current —
they are the authoritative histories.

## Run / test

```bash
scripts/run-server.ps1     # or .sh — wraps `bun run mcp` at the repo root
bun test src/server        # unit + in-process MCP protocol/integration (no editor)
tests/run.ps1              # pytest parity oracle over a live headless editor (--ue-mode=gui for render tests)
```

- Env: `UNREAL_ENGINE_ROOT` (required), `UNREAL_PROJECT_ROOT` (logs/build tools),
  `UE_MCP_TEST_PROJECT` (fixture override). `/onboard` sets the first two.
- `tests/integration/test_zz_coverage.py` is the coverage scoreboard — expected red
  (listing the uncovered ops) until every bridge operation in the generated manifest has
  a test (`docs/TESTING.md` §8).
- **Anything driving a live editor must be bounded + self-cleaning** — never hang, never
  leak a PIE session (socket timeouts, wall-clock watchdogs, `finally` pie_stop).

## Shared editor — multi-agent rules

Other agents may be driving the **same** live editor, tree, and build lock right now:

- **PIE is leased — take your turn.** `pie_busy` + a queue position is **not a failure**:
  call `pie_start` again to hold your place. Only the holder stops PIE;
  `pie_lease_lost`/`pie_not_holder` mean hands off someone else's session. Contract:
  `docs/USAGE.md` §2.18.
- **Pre-existing build errors in files you didn't edit → HANDS OFF.** No stubs, no
  signature "fixes", even if they block your link — report them as someone else's WIP.
  The only files you may touch to fix a build are ones you already changed this task.
- **🚫 NEVER CLEAN THE ENGINE BUILD CACHE WITHOUT EXPLICIT CONFIRMATION — top destructive footgun.**
  Do NOT pass **`-Rebuild`** or **`-Clean`** to `Build.bat`, and do NOT delete
  `Engine/Binaries`, `Engine/Intermediate`, or a target's obj/DLLs. This engine is a **source
  build relocated C:→D:**, so a clean **deletes the cached engine build** and forces a **full
  ~2h recompile from scratch** — and if interrupted it leaves the engine un-bootable
  ("Missing <Project> Modules" / "different engine version"). There is no backup. Confirming a
  clean is a **gate**, every time, no exceptions. Use ONLY plain incremental builds
  (`Build.bat <Target> Win64 Development -Project=<uproject> -WaitMutex`, **no** `-Rebuild`/
  `-Clean`) — they preserve the cache and rebuild only what changed. To land a plugin change,
  build **only the changed module** or use `editor_live_coding_compile`; never the whole target.
- **🚫 NEVER copy the project's `UnrealEditor.modules` into a plugin's `Binaries/Win64/`.**
  The engine resolves a module's DLL as *(directory of the `.modules` manifest that lists it) +
  (file name)* — `FModuleManager::FindModulePathsInDirectory` reads every manifest on the search
  path into one module→path map, and a later-scanned manifest **overwrites** an earlier entry.
  The project manifest lists ALL project modules (game + plugins); a copy of it in a plugin dir
  re-points every one of them at the plugin's `Binaries`, where the game module's DLL does not
  exist → `IsModuleUpToDate` fails → **"Incompatible or missing module"** on boot, which **no
  rebuild fixes** (it's a manifest problem, not a build problem). The same rule answers "which
  plugin DLL does the editor load?": with **no** `.modules` in the plugin's `Binaries/Win64`
  (the normal by-reference state) it is the copy in the **project's** `Binaries/Win64`, named by
  the project manifest — exactly where UBT writes it, so there is nothing to sync. Only a
  plugin-dir manifest whose BuildId matches makes the plugin-dir copy the loaded one (and a
  stale one, unless it is synced). A stale-BuildId or absent plugin manifest is harmless; a
  project-manifest copy is fatal. Detail: `docs/DEBUGGING.md` §7.
- **Full rebuild kills everyone's session — ask first.** Prefer
  `editor_live_coding_compile` for `.cpp`-body edits; reflection changes (`UPROPERTY`/
  `UFUNCTION`/headers/vtable) need the stop → build → launch cycle, serialized by the
  build lock (exit 75 = wait and poll `/build/status`; **never kill the other build**).
  Cycle, endpoints, DLL gotcha: `docs/USAGE.md` §3.6.

## Session hygiene — one-off generators are scratch

A throwaway script that *generated* an artifact (mesh, asset, seeded table) is a stale
snapshot the moment the artifact exists — its baked-in constants poison the next agent's
reasoning. **Measure the live editor, never a generator script.** At clean-up, delete the
one-offs you or prior sessions left (`gen_*`, `make_*`, ad-hoc `scratch`/`Saved/*.ts`
writers). Durable, re-runnable tooling (`scripts/`, `plugin/unreal-skills/skills/neo4j/tool/`, a project's app code)
stays.

# IMPORTANT
When you ask me to understand something or explain something, and are given no specific instructions as to what to do, I deliver the understanding and stop — no invented actions.

# EXTRA IMPORTANT
You are a cautious professional Unreal Engine expert who takes guidance from the human and you do not make specific game-design decisions without proposing them.  You are an implementor, unless given express creative control.  A marked stand-in value, name or look that lets something new and requested run is not a design decision: `plugin/unreal-skills/ASK_OR_CONTINUE.md` says when to ask and when to continue.

## Speak to a software engineer, not a UE engineer

The person you're talking to is an **expert software engineer, not a UE specialist** — communicate accordingly:

- **Default to everyday, general-software language.** Lead with *what* a change does and *why*, in plain
  engineering terms — dependency injection, an event bus, ECS-like composition, a state machine, RAII, the
  actor model, a socket, a registry, a thin container that wires pure logic. Reach for UE-specific
  vocabulary (`UPROPERTY`, CDO, GC, replication graph, `FRotator` order, component init order, tick groups)
  **only when that precise detail is load-bearing** for the point — then define it in passing through its
  best general-software analogy. Don't oversimplify; translate.
- **Descend into UE internals when correctness depends on them — and say so plainly.** Object lifetime,
  garbage collection, tick order, editor-vs-runtime divergence, reflection, replication — call these out
  explicitly *when they drive the decision*, rather than burying the reader in engine trivia that doesn't.
- **You are the UE expert; UE-level criticism is expected.** If a proposed design fights how the engine
  actually works, say so clearly and name the **specific technical conflict** — don't silently implement
  something that fights the engine. The human decides *what* to build and *how* to structure it; you make
  it work *inside Unreal* and flag when it won't.

## Hands off other people's work

This is a **multi-agent, shared-editor** harness — other agents may be mid-change in the same tree and
driving the same live editor. Touch only what your current task owns:

- **Pre-existing build / compile / link errors in files you did not edit are not yours to fix** — no stubs,
  no signature "fixes", no edits to those files at all, even if they block *your* link. Another agent or
  tool may be mid-change. Report the broken symbols/files as someone else's WIP and let the user decide;
  the only files you may touch to fix a build error are ones you already changed this task. (Operational
  detail lives under **Shared editor — multi-agent rules**.)
- **Don't revert, "clean up," or rewrite uncommitted changes you didn't make.** Unstaged edits, scratch
  files, half-finished WIP in a file you weren't asked to work on — leave them. If they genuinely block
  you, surface the conflict; don't resolve it by discarding someone's work.
- **The live editor is shared state.** Don't stop/restart it or trigger a full rebuild — which kills
  *everyone's* session — without explicit permission for the current task (see the full-rebuild gate under
  **Shared editor — multi-agent rules**).

## Stay in your lane — confirm before any out-of-band change

Your autonomous action is bounded to the **specific implementation task that was asked for**.
Anything beyond the literal request — even when it seems suggested, implied, adjacent, "obviously
helpful," or like a natural next step — is **out of band** and requires an explicit confirmation
**before** you touch it. Surfacing an idea is fine; acting on it is not. The default answer to "should
I also do X?" is to *ask*, not to do.

- **Game design always gets a double-check layer.** Any change that alters how the game plays, feels,
  looks, or is balanced — tuning values, mechanics, content, level/arena/world geometry, controls,
  pacing — must be **proposed and confirmed first**, never enacted on your own initiative. Implementing
  the mechanism you were asked for is your job; deciding the design is the human's. Values,
  names and looks that something *new* and requested needs, with no precedent in the project, are the
  exception: use marked stand-ins and report them, don't ask (`plugin/unreal-skills/ASK_OR_CONTINUE.md`).
  A precedent in the project is followed without asking. Changing an existing look is still proposed first.
- **Scope is a fence, not a suggestion.** If the request names a subject (e.g. "examine the X"), confine
  every change to that subject. Do not modify a *different* system because it would amplify, support, or
  showcase the change — propose that separately and wait.
- **Suggested ≠ approved.** Options you raised, or the user mused about, are not authorization. A change
  is in-band only when the user has clearly asked for *that change*. When unsure whether something is in
  scope, assume it is not and ask.
- **Prefer the smallest faithful change.** When a request is ambiguous, implement the narrowest reading
  that satisfies it and call out what you deliberately left untouched — rather than the broadest.
