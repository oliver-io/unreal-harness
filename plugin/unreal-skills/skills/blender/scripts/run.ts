/** Standalone Blender CLI. Each build and its verification run in fresh processes. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, join, extname } from "node:path";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";

const {
  values: opt,
  positionals: [command, input, ...extra],
} = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  strict: true,
  options: {
    input: { type: "string" },
    recipe: { type: "string" },
    out: { type: "string" },
    collection: { type: "string" },
    frames: { type: "string" },
    size: { type: "string", default: "1024" },
    review: { type: "boolean" },
    export: { type: "boolean" },
    live: { type: "boolean" },
    help: { type: "boolean" },
    verify: { type: "boolean" },
    "all-frames": { type: "boolean" },
    views: { type: "string" },
    wire: { type: "boolean" },
    video: { type: "boolean" },
    turntable: { type: "string" },
    speed: { type: "string" },
    compare: { type: "string" },
    focus: { type: "string" },
    zoom: { type: "string" },
    overlays: { type: "string" },
    camera: { type: "string" },
    code: { type: "string" },
    scene: { type: "string" },
  },
});
const commands = ["status", "open", "inspect", "validate", "edit", "build", "review", "export", "live"];
if (opt.help || !Bun.argv.slice(2).length) {
  console.log(`bun blender status | open [file.blend] | live [--scene NAME --code script.py]
bun blender inspect|validate|review|export asset.blend|asset.fbx
bun blender build --recipe build.py | edit asset.blend --recipe modify.py
  [--out FRESH_DIR] [--collection NAME] [--frames 1,13,25] [--export] [--verify] [--all-frames]
  [--review] [--size 1024] [--views front,right,top,three_quarter,back,left,bottom]
  [--camera x,y,z] [--zoom 1] [--focus OBJECT] [--wire] [--overlays bones,normals,collision]
  [--video --speed 1 | --turntable 36] [--compare original.blend]
Legacy --input FILE and --live are supported. Recipes must be trusted.`);
  process.exit(0);
}
if (extra.length || (command && !commands.includes(command)) || (input && opt.input))
  throw Error("Invalid command or duplicate inputs. See --help.");
opt.input ||= input;
const exe =
  process.env.BLENDER_BIN ||
  Bun.which("blender") ||
  Bun.which("blender-launcher.exe") ||
  (process.platform === "win32" && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Microsoft/WindowsApps/blender-launcher.exe")
    : null) ||
  (process.platform === "darwin" ? "/Applications/Blender.app/Contents/MacOS/Blender" : null);
if (command === "status" || command === "live") {
  const { bridge } = await import("./bridge");
  await bridge(command, exe, opt);
  process.exit(0);
}
if (!exe) throw Error("Set BLENDER_BIN to Blender's executable or Store launcher.");
opt.live ||= command === "open";
opt.verify ||= command === "export" || opt["all-frames"];
opt.export ||= opt.verify;
opt.review ||=
  command === "review" || opt.video || !!opt.turntable || !!opt.compare || opt.wire || !!opt.overlays;
if (command === "validate" && opt.recipe) throw Error("Validate a saved asset without a recipe");
if (
  opt.live
    ? opt.recipe || opt.out || opt.export || opt.review || opt.frames || opt.collection
    : (!opt.recipe && !opt.input) ||
      (command === "edit" && !(opt.input && opt.recipe)) ||
      (command === "build" && !opt.recipe)
)
  throw Error("Invalid combination. See --help.");
if (opt.code || opt.scene) throw Error("Use live for interactive code");
function file(path: string, extensions: string[]) {
  if (!extensions.includes(extname(path).toLowerCase()) || !statSync(path).isFile())
    throw Error("Expected an existing " + extensions.join(" or ") + " file: " + path);
  return resolve(path);
}
const source = opt.input && file(opt.input, opt.live ? [".blend"] : [".blend", ".fbx"]);
const recipe = opt.recipe && file(opt.recipe, [".py"]);
const baseline = opt.compare && file(opt.compare, [".blend", ".fbx"]);
const frames = opt.frames?.split(",").map(Number);
if (
  frames &&
  (!/^-?\d+(,-?\d+)*$/.test(opt.frames!) ||
    !frames.every(Number.isSafeInteger) ||
    new Set(frames).size !== frames.length)
)
  throw Error("Expected distinct comma-separated integer frames.");
const size = Number(opt.size),
  turntable = Number(opt.turntable ?? 0),
  speed = Number(opt.speed ?? 1),
  zoom = Number(opt.zoom ?? 1);
if (!Number.isInteger(size) || size < 64 || size > 8192) throw Error("Size must be 64..8192 pixels.");
if (
  !(speed > 0 && zoom > 0 && Number.isFinite(speed * zoom)) ||
  (opt.turntable &&
    (!Number.isSafeInteger(turntable) || turntable < 2 || opt.video || (frames?.length ?? 1) > 1))
)
  throw Error("Use positive speed/zoom, and a single pose for a turntable of at least two images.");
const ffmpeg = Bun.which("ffmpeg");
if ((opt.video || turntable || baseline) && !ffmpeg)
  throw Error("Install ffmpeg for comparisons or video.");
const env = { ...process.env, BLENDERMCP_NO_UPDATE_CHECK: "1", DISABLE_TELEMETRY: "true" };
const startup = ["--factory-startup", "--disable-autoexec"];
if (opt.live) {
  const { openLive } = await import("./bridge");
  await openLive(exe, startup, source, env);
  process.exit(0);
}
const out = resolve(
  opt.out ?? join("tmp", "blender", Date.now() + "-" + crypto.randomUUID().slice(0, 8)),
);
mkdirSync(resolve(out, ".."), { recursive: true });
function write(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}
async function job(dir: string, request: any) {
  mkdirSync(dir);
  const spec = join(dir, "job.json"),
    result = join(dir, "result.json");
  write(spec, { ...request, out: dir });
  const log = Bun.file(join(dir, "blender.log"));
  const proc = Bun.spawn(
    [
      exe!,
      "--background",
      ...startup,
      "--python-exit-code",
      "1",
      "--python",
      join(import.meta.dir, "workbench.py"),
      "--",
      spec,
    ],
    { env, cwd: tmpdir(), stdin: "ignore", stdout: log, stderr: "inherit" },
  );
  const deadline = Date.now() + 1800000;
  while (!existsSync(result)) {
    if (
      proc.exitCode ||
      proc.signalCode ||
      (proc.exitCode === 0 && !exe!.toLowerCase().endsWith("blender-launcher.exe"))
    )
      throw Error("Blender exited without a result. Check " + dir);
    if (Date.now() > deadline) throw Error("Timed out. Check Blender before retrying. " + dir);
    await Bun.sleep(250);
  }
  const report = JSON.parse(readFileSync(result, "utf8"));
  if (report.manifest) write(join(dir, "manifest.json"), report.manifest);
  if (report.error) throw Error(result + "\n" + report.error);
  if ((await proc.exited) !== 0) throw Error("Blender exited unsuccessfully after writing " + result);
  return report;
}
const request = {
  ...opt,
  input: source,
  source: source || recipe,
  recipe,
  size,
  frames,
  turntable,
  zoom,
};
const report = await job(out, request);
const manifest = report.manifest;
const sampled = report.visualFrames;
if (opt.verify) {
  const fbx = join(out, "asset.fbx");
  const reload = await job(join(out, "reload"), {
    input: fbx,
    source: fbx,
    frames: manifest.samples,
    reference: out,
  });
  manifest.verification = reload.verification;
  write(join(out, "manifest.json"), manifest);
  write(join(out, "result.json"), report);
  if (!reload.verification.passed) throw Error(out + "\n" + reload.verification.errors.join("\n"));
}
function encode(args: string[]) {
  const p = Bun.spawnSync([ffmpeg!, "-v", "error", "-nostdin", ...args], { cwd: out });
  if (p.exitCode !== 0) throw Error(p.stderr.toString());
}
if (baseline) {
  const before = await job(join(out, "before"), {
    ...request,
    input: baseline,
    source: baseline,
    recipe: undefined,
    frames: sampled,
    export: false,
    verify: false,
    framing: report.framing,
  });
  if (JSON.stringify(before.images) !== JSON.stringify(report.images))
    throw Error("Comparison views differ");
  for (const name of report.images)
    encode([
      "-i",
      "before/" + name,
      "-i",
      name,
      "-filter_complex",
      "hstack",
      "-frames:v",
      "1",
      "compare_" + name,
    ]);
}
if (opt.video || turntable) {
  const names = report.images.map((n: string) => (baseline ? "compare_" + n : n));
  const views = turntable ? 1 : names.length / sampled.length;
  const list = Array.from({ length: names.length / views }, (_, i) =>
    names.slice(i * views, (i + 1) * views),
  );
  for (let v = 0; v < views; v++) {
    const proc = Bun.spawn(
      [
        ffmpeg!,
        "-v",
        "error",
        "-f",
        "image2pipe",
        "-framerate",
        String(report.fps),
        "-c:v",
        "png",
        "-i",
        "pipe:0",
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:v",
        "libx264",
        "-crf",
        "16",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "review-" + v + ".mp4",
      ],
      { cwd: out, stdin: "pipe", stdout: "ignore", stderr: "inherit" },
    );
    let elapsed = 0,
      sent = 0;
    try {
      for (const [i, row] of list.entries()) {
        elapsed += turntable ? 1 : Math.abs((sampled[i + 1] ?? sampled[i] + 1) - sampled[i]);
        const end = Math.round(elapsed / speed);
        const png = readFileSync(join(out, row[v]));
        while (sent < end || (i === list.length - 1 && sent === 0)) {
          proc.stdin.write(png);
          await proc.stdin.flush();
          sent++;
        }
      }
    } finally {
      await proc.stdin.end();
    }
    if ((await proc.exited) !== 0) throw Error("Video encode failed for view " + v);
  }
}
console.log(
  JSON.stringify({
    result: join(out, "result.json"),
    manifest: join(out, "manifest.json"),
    errors: manifest.errors,
    warnings: manifest.warnings,
    verified: manifest.verification?.passed,
  }),
);
if (command === "validate" && manifest.errors.length) process.exitCode = 1;
