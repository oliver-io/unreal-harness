import {
  blenderExecutable,
  waitBlender,
  bounded,
} from "../../plugin/unreal-skills/skills/blender/scripts/process";
import { guardWrite } from "./guard";
/** Blender manifests -> isolated Unreal Python commandlet. Never attaches to a live editor. */
import { parseArgs } from "node:util";
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join, basename, dirname } from "node:path";
import { createHash } from "node:crypto";
const { values: o, positionals: dirs } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    project: { type: "string" },
    destination: { type: "string" },
    out: { type: "string" },
    mode: { type: "string", default: "preview" },
    name: { type: "string" },
    render: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (o.help || !dirs.length) {
  console.log(
    "bun blender:ue <package-folder> [...] --project file.uproject --destination /Game/Folder [--name SingleAssetName] [--mode preview|apply|read|update] [--render] [--out NEW_FOLDER]",
  );
  process.exit(o.help ? 0 : 1);
}
const root = process.env.UNREAL_ENGINE_ROOT;
if (
  !o.project?.endsWith(".uproject") ||
  !root ||
  !o.destination ||
  !/^\/Game(?:\/[A-Za-z0-9_]+)+$/.test(o.destination) ||
  !["preview", "apply", "read", "update"].includes(o.mode)
)
  throw Error("Specify UNREAL_ENGINE_ROOT, --project, --destination and a valid mode. See --help");
const project = realpathSync(o.project);
if (["apply", "update"].includes(o.mode)) await guardWrite(project);
const engine = join(root, "Engine/Binaries/Win64/UnrealEditor-Cmd.exe");
if (!existsSync(engine)) throw Error("Missing " + engine);
const out = resolve(o.out ?? join("tmp", "blender-ue", crypto.randomUUID()));
const names = new Set<string>();
if (o.name && dirs.length !== 1) throw Error("--name requires exactly one package");
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const items = dirs.map((dir) => {
  const source = realpathSync(dir);
  const name = o.name || basename(source);
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || names.has(name.toLowerCase()))
    throw Error("Unique alphanumeric package folder names required: " + name);
  names.add(name.toLowerCase());
  const manifest = join(source, "manifest.json");
  const m = JSON.parse(readFileSync(manifest, "utf8"));
  const fbx = join(source, "asset.fbx");
  if (
    m.schema !== 1 ||
    !m.verification?.passed ||
    !Object.keys(m.surfaces ?? {}).length ||
    m.errors.length ||
    m.fbx.file !== "asset.fbx" ||
    !existsSync(fbx) ||
    m.axes.forward !== "-Y" ||
    m.axes.up !== "Z"
  )
    throw Error("Expected a Blender-verified delivery with -Y forward and Z up: " + source);
  const digest = hash(fbx);
  if (m.fbx.sha256 !== digest) throw Error("FBX changed since verification: " + fbx);
  for (const tex of m.textures) {
    if (
      !/^textures\/[a-f0-9]{64}\.(png|bmp|jpg|jpeg|tga|exr|tiff|hdr)$/i.test(tex.file) ||
      hash(join(source, tex.file)) !== tex.sha256
    )
      throw Error("Missing, modified or unsupported texture: " + tex.file);
  }
  const skeletal = !!(m.animation || m.morphs || Object.keys(m.rigs).length);
  const target = resolve(dirname(project), "Content", o.destination!.slice(6), name);
  if (["preview", "apply"].includes(o.mode) && existsSync(target) && readdirSync(target).length)
    throw Error("Destination in use: " + target);
  return {
    name,
    source,
    skeletal,
    file: skeletal ? join(out, "stage", name, "asset.fbx") : fbx,
    fbxHash: digest,
    manifestHash: hash(manifest),
  };
});
mkdirSync(dirname(out), { recursive: true });
mkdirSync(out);
const job = join(out, "job.json");
writeFileSync(
  job,
  JSON.stringify(
    { items, project, mode: o.mode, destination: o.destination, render: o.render },
    null,
    2,
  ),
);
console.log("Job: " + job);
async function run(args: string[], label: string, expected: string, failure: string) {
  const proc = Bun.spawn(args, {
    env: { ...process.env, HARNESS_BLENDER_BUN: process.execPath, HARNESS_BLENDER_JOB: job },
    stdin: "ignore",
    stdout: Bun.file(join(out, label + ".txt")),
    stderr: "inherit",
  });
  const done = join(out, expected),
    err = join(out, failure);
  if (label === "stage")
    await waitBlender(
      proc,
      args[0],
      join(out, "blender.pid"),
      () => existsSync(done) || existsSync(err),
    );
  const status = await bounded(proc, () => proc.exited, 1800000, label + " " + out);
  if (status || !existsSync(done) || existsSync(err))
    throw Error(
      existsSync(err) ? readFileSync(err, "utf8") : label + " exited " + status + "; inspect " + out,
    );
}
if (o.mode !== "read" && items.some((i) => i.skeletal)) {
  const blender = blenderExecutable();
  await run(
    [
      blender,
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      join(import.meta.dir, "stage.py"),
      "--",
      job,
    ],
    "stage",
    "stage.json",
    "problem.txt",
  );
}
if (["apply", "update"].includes(o.mode)) await guardWrite(project);
await run(
  [
    engine,
    project,
    "-run=pythonscript",
    "-script=" + join(import.meta.dir, "engine.py"),
    "-abslog=" + join(out, "engine.log"),
    "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities,GeometryScripting",
    // No editor bridge in commandlets. Avoid claiming another session's MCP_Unified.log.
    "-DisablePlugins=UnrealMCP",
    "-unattended",
    "-nop4",
    "-nosplash",
    "-nosound",
    "-stdout",
    "-FullStdOutLogOutput",
    ...(o.render ? ["-AllowCommandletRendering", "-RenderOffscreen"] : ["-nullrhi"]),
  ],
  "unreal",
  "complete.json",
  "failure.txt",
);
console.log(join(out, "assets.json"));
