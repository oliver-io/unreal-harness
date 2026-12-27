import {
  blenderExecutable,
  waitBlender,
  bounded,
} from "../../plugin/unreal-skills/skills/blender/scripts/process";
import { guardWrite } from "./guard";
/** Native Unreal mesh checkout and guarded return. */
import { parseArgs } from "node:util";
import {
  mkdirSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";

const {
  values: o,
  positionals: [mode, source, ...extra],
} = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    project: { type: "string" },
    out: { type: "string" },
    layer: { type: "string" },
    clip: { type: "string" },
    blend: { type: "string" },
    "new-rig": { type: "boolean" },
    to: { type: "string" },
    "in-place": { type: "boolean" },
    write: { type: "boolean" },
    render: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (
  o.help ||
  !source ||
  extra.length ||
  !["checkout", "return"].includes(mode)
) {
  console.log(`bun blender:roundtrip checkout /Game/Path/Mesh [--clip /Game/Path/Anim | --layer base|high] --project FILE --out NEW
bun blender:roundtrip return CHECKOUT [--blend EDIT.blend] (--to /Game/Path/Copy [--new-rig] | --in-place) [--write] [--render] --out NEW`);
  process.exit(o.help ? 0 : 1);
}
const root = process.env.UNREAL_ENGINE_ROOT;
if (!root || !o.out) throw Error("Set UNREAL_ENGINE_ROOT and --out");
const out = resolve(o.out);
const valid = (s: string) => /^\/Game(?:\/[A-Za-z0-9_]+)+$/.test(s);
const checkout = mode === "checkout";
if (o.layer && (!checkout || o.clip || !["base", "high"].includes(o.layer)))
  throw Error("--layer base|high is for static checkout");
if (o["new-rig"] && !o.to) throw Error("--new-rig needs --to");
if (
  checkout
    ? !o.project?.endsWith(".uproject") ||
      !valid(source) ||
      (o.clip && !valid(o.clip)) ||
      o.to ||
      o.write ||
      o.blend ||
      o["in-place"]
    : o.project ||
      o.clip ||
      !!o.to === !!o["in-place"] ||
      (o.to && !valid(o.to))
)
  throw Error("Invalid arguments. See --help");
const origin = checkout ? out : realpathSync(source);
const former = checkout
  ? null
  : JSON.parse(readFileSync(join(origin, "job.json"), "utf8"));
if (
  !checkout &&
  (former.mode !== "checkout" ||
    !valid(former.asset) ||
    (former.clip && !valid(former.clip)) ||
    !existsSync(join(origin, "complete.json")))
)
  throw Error("Expected completed checkout");
if (o["new-rig"] && o.to!.split("/").length < 4)
  throw Error("New rigs require a dedicated folder");
const project = realpathSync(checkout ? o.project! : former.project);
if (o.write) await guardWrite(project);
const asset = checkout ? source : former.asset;
const clip = checkout ? o.clip : former.clip;
const target = o.to || asset;
if (o.to && target.toLowerCase() === asset.toLowerCase())
  throw Error("Use --in-place to replace the source");
mkdirSync(dirname(out), { recursive: true });
mkdirSync(out);
const blender = join(
  import.meta.dir,
  "../../plugin/unreal-skills/skills/blender/scripts/run.ts",
);
async function run(args: string[], job: string, log: string) {
  const proc = Bun.spawn(args, {
    env: {
      ...process.env,
      HARNESS_BLENDER_BUN: process.execPath,
      HARNESS_BLENDER_JOB: job,
    },
    stdout: Bun.file(join(dirname(job), log + ".txt")),
    stderr: "inherit",
    stdin: "ignore",
  });
  if (log === "stage")
    await waitBlender(
      proc,
      args[0],
      join(out, "blender.pid"),
      () =>
        existsSync(join(out, "stage.json")) ||
        existsSync(join(out, "problem.txt")),
    );
  if (
    await bounded(
      proc,
      () => proc.exited,
      log === "unreal" ? 1800000 : 7200000,
      log + " " + dirname(job),
    )
  ) {
    const dir = dirname(job);
    for (const name of [
      "failure.txt",
      "problem.txt",
      "delivery/result.json",
      "work/result.json",
    ]) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      const message = readFileSync(file, "utf8");
      const reason = name.endsWith("json")
        ? JSON.parse(message).error
        : message;
      if (reason) throw Error(reason + "\n" + dir);
    }
    throw Error("Inspect " + join(dir, log + ".txt"));
  }
}
const job = join(out, "job.json");
const settings = {
  layer: o.layer,
  newRig: o["new-rig"],
  origin,
  project,
  asset,
  clip,
  target,
  mode,
  write: o.write,
  render: o.render,
};
writeFileSync(job, JSON.stringify(settings, null, 2));
async function unreal(file: string, render: boolean) {
  const dir = dirname(file);
  await run(
    [
      join(root!, "Engine/Binaries/Win64/UnrealEditor-Cmd.exe"),
      project,
      "-run=pythonscript",
      "-script=" + join(import.meta.dir, "roundtrip.py"),
      "-abslog=" + join(dir, "engine.log"),
      "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities,GeometryScripting,MeshModelingToolset",
      "-DisablePlugins=UnrealMCP",
      "-unattended",
      "-nop4",
      "-nosplash",
      "-nosound",
      "-stdout",
      "-FullStdOutLogOutput",
      ...(render
        ? ["-AllowCommandletRendering", "-RenderOffscreen"]
        : ["-nullrhi"]),
    ],
    file,
    "unreal",
  );
  if (!existsSync(join(dir, "complete.json")))
    throw Error("Unreal did not complete: " + dir);
}
if (checkout) {
  // Skeletal FBX export needs MeshObject (SkinnedMeshComponent.cpp). Explicit layers enforce static-only export.
  await unreal(job, !o.layer || !!o.render);
  await run(
    [
      process.execPath,
      blender,
      "edit",
      join(out, "source.fbx"),
      "--recipe",
      join(import.meta.dir, "checkout.py"),
      "--out",
      join(out, "work"),
    ],
    job,
    "blender",
  );
  console.log(join(out, "work", "source.blend"));
} else {
  const delivery = join(out, "delivery");
  await run(
    [
      process.execPath,
      blender,
      "edit",
      realpathSync(o.blend || join(origin, "work", "source.blend")),
      "--recipe",
      join(import.meta.dir, "prepare.py"),
      "--all-frames",
      "--out",
      delivery,
    ],
    job,
    "blender",
  );
  const manifest = JSON.parse(
    readFileSync(join(delivery, "manifest.json"), "utf8"),
  );
  if (!manifest.verification?.passed || manifest.errors.length)
    throw Error(JSON.stringify(manifest.errors));
  const file = join(delivery, "asset.fbx");
  if (
    manifest.fbx.sha256 !==
    new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex")
  )
    throw Error("FBX changed since verification: " + file);
  const item = {
    name: target.split("/").at(-1),
    source: delivery,
    skeletal: !!(
      manifest.animation ||
      manifest.morphs ||
      Object.keys(manifest.rigs).length
    ),
    file: join(delivery, "asset.fbx"),
  };
  if (item.skeletal) item.file = join(out, "stage", item.name!, "asset.fbx");
  writeFileSync(job, JSON.stringify({ ...settings, items: [item] }, null, 2));
  if (item.skeletal) {
    const exe = blenderExecutable();
    await run(
      [
        exe,
        "-b",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "1",
        "--python",
        join(import.meta.dir, "stage.py"),
        "--",
        job,
      ],
      job,
      "stage",
    );
    if (!existsSync(join(out, "stage.json")))
      throw Error("Stage failed: " + out);
  }
  if (o.write) await guardWrite(project);
  await unreal(job, !!o.render);
  if (o.write) {
    const check = join(out, "reload", "job.json");
    mkdirSync(dirname(check));
    writeFileSync(
      check,
      JSON.stringify({ ...settings, mode: "reload", items: [item] }, null, 2),
    );
    await unreal(check, false);
  }
  console.log(join(out, "comparison.json"));
}
