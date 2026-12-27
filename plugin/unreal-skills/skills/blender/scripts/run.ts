/** Bun host for Blender's embedded Python. No editor or active MCP session required. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, join, extname } from "node:path";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";

const {values: opt} = parseArgs({ args: Bun.argv.slice(2), strict: true, options: {
  input: {type:"string"}, recipe:{type:"string"}, out:{type:"string"},
  collection:{type:"string"}, frames:{type:"string"}, size:{type:"string",default:"1024"},
  review:{type:"boolean"}, export:{type:"boolean"}, live:{type:"boolean"}, help:{type:"boolean"},
}});
if (opt.help) {
  console.log("bun run.ts --live [--input asset.blend]\n" +
    "bun run.ts (--recipe build.py | --input asset.blend) --out NEW_DIR " +
    "[--collection NAME] [--review] [--frames 1,12,24] [--size 1024] [--export]");
  process.exit(0);
}
const exe = process.env.BLENDER_BIN || Bun.which("blender") || Bun.which("blender-launcher.exe") ||
  (process.platform === "win32" && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA,"Microsoft/WindowsApps/blender-launcher.exe") : null) ||
  (process.platform === "darwin" ? "/Applications/Blender.app/Contents/MacOS/Blender" : null);
if (!exe) throw Error("Set BLENDER_BIN to Blender's executable or Store launcher.");
if (opt.live ? (opt.recipe || opt.out || opt.export || opt.review || opt.frames || opt.collection) :
  (!opt.out || !!opt.recipe === !!opt.input)) throw Error("Invalid combination. See --help.");
const source = opt.input || opt.recipe;
if (source && (!(opt.live ? [".blend"] : opt.input ? [".blend",".fbx"] : [".py"]).includes(extname(source).toLowerCase()) || !statSync(source).isFile()))
  throw Error("Expected an existing .blend or .fbx input (live requires .blend) or a trusted .py recipe.");
const frames = opt.frames?.split(",").map(Number);
if (frames && (!/^-?\d+(,-?\d+)*$/.test(opt.frames!) || !frames.every(Number.isSafeInteger)))
  throw Error("Expected comma-separated integer frames.");
const size = Number(opt.size);
if (!Number.isInteger(size) || size < 64 || size > 8192) throw Error("Size must be 64..8192 pixels.");
const args = ["--factory-startup","--disable-autoexec"];
const env = {...process.env, BLENDERMCP_NO_UPDATE_CHECK:"1", DISABLE_TELEMETRY:"true"};
if (opt.live) {
  // Enable only in this process. No preference writes and no listener on ordinary launches.
  if (opt.input) args.push(resolve(opt.input));
  args.push("--python", join(import.meta.dir,"live.py"));
  const gui = Bun.spawn([exe,...args],{env,stdio:["ignore","ignore","ignore"]});
  gui.unref();
  console.log("Requested a dedicated Blender window. Check get_addon_status and scene identity before edits.");
} else {
  const out = resolve(opt.out!);
  mkdirSync(resolve(out,".."),{recursive:true});
  mkdirSync(out); // exclusive, even for concurrent builds with the same destination
  const spec = join(out,"job.json"), result = join(out,"result.json");
  writeFileSync(spec, JSON.stringify({...opt, size, frames, out, source:resolve(source!)},null,2));
  args.unshift("--background");
  args.push("--python-exit-code","1","--python",join(import.meta.dir,"workbench.py"),"--",spec);
  const proc = Bun.spawn([exe,...args],{env,cwd:tmpdir(),stdio:["ignore","inherit","inherit"]});
  // The Store launcher can return before the actual Blender process.
  const deadline = Date.now()+1800000;
  while (!existsSync(result)) {
    if (proc.exitCode || proc.signalCode) throw Error("Blender exited before reporting. See " + out);
    if (proc.exitCode === 0 && !exe.toLowerCase().endsWith("blender-launcher.exe"))
      throw Error("Blender exited without a result. See " + out);
    if (Date.now()>deadline) throw Error("Timed out. Check Blender before retrying in a new folder.");
    await Bun.sleep(250);
  }
  const report = JSON.parse(readFileSync(result,"utf8"));
  if (report.error) throw Error(report.error);
  if (await proc.exited !== 0) throw Error("Blender exited unsuccessfully after writing " + result);
  console.log(result);
}
