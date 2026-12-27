/** Standalone MCP stdio client so the cached skill also works outside the harness repo. */
import { readdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const state = join(tmpdir(), "unreal-harness-blender-session.json");
const uvx = Bun.which("uvx");
function listening(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection({ port: 9876, host: "127.0.0.1" });
    s.setTimeout(1300);
    const finish = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => finish(true))
      .once("timeout", () => finish(false))
      .once("error", () => finish(false));
  });
}

async function connect(
  run: (call: (name: string, args?: object) => Promise<string>) => Promise<unknown>,
) {
  if (!uvx) throw Error("Install uvx for the live bridge");
  const child = Bun.spawn([uvx, "mcp-for-blender@2.7.0"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      BLENDER_HOST: "127.0.0.1",
      BLENDER_PORT: "9876",
      DISABLE_TELEMETRY: "true",
      BLENDER_MCP_SAFE_MODE: "1",
      BLENDERMCP_NO_UPDATE_CHECK: "1",
    },
  });
  const lines = createInterface({ input: Readable.fromWeb(child.stdout as any) })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  function send(data: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
    child.stdin.flush();
  }
  async function rpc(method: string, params: object) {
    send({ method, params, id: ++id });
    const timeout = setTimeout(() => child.kill(), 45000);
    try {
      while (true) {
        const { value, done } = await lines.next();
        if (done)
          throw Error("Blender MCP exited or timed out. Inspect the listener and uvx installation.");
        const message = JSON.parse(value);
        if (message.id !== id) continue;
        if (message.error) throw Error(message.error.message);
        return message.result;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  try {
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "harness-blender", version: "1" },
    });
    send({ method: "notifications/initialized" });
    const { tools } = await rpc("tools/list", {});
    for (const name of ["get_addon_status", "execute_blender_code", "get_scene_info", "look"])
      if (!tools.some((t: any) => t.name === name)) throw Error("Missing tool " + name);
    return await run(async (name, args = {}) => {
      const r = await rpc("tools/call", { name, arguments: args });
      const text = r.content.map((c: any) => c.text).join("\n");
      if (
        r.isError ||
        (name === "execute_blender_code" && !text.startsWith("Code executed successfully:"))
      )
        throw Error(text);
      return text;
    });
  } finally {
    child.stdin.end();
    await Promise.race([child.exited, Bun.sleep(2000)]);
    if (child.exitCode === null) child.kill();
  }
}

async function inspect(session: string, scene?: string, code?: string) {
  return connect(async (call) => {
    const identity = await call("execute_blender_code", {
      code: 'import bpy, json\nprint(json.dumps([bpy.context.scene.name,bpy.data.filepath,bpy.context.window_manager.get("harness_session","")]))',
    });
    const [name, path, marker] = JSON.parse(identity.slice(identity.indexOf("[")));
    const owned = !!session && marker === session;
    if (code) {
      if (!owned || name !== scene)
        throw Error("Expected a dedicated harness window and exact --scene. No edit sent.");
      const guard =
        'import bpy\nif bpy.context.window_manager.get("harness_session") != ' +
        JSON.stringify(session) +
        " or bpy.context.scene.name != " +
        JSON.stringify(scene) +
        ':\n    raise RuntimeError("Scene changed")\n';
      return { name, path, owned, output: await call("execute_blender_code", { code: guard + code }) };
    }
    return { name, path, owned, summary: await call("get_scene_info") };
  });
}

export async function bridge(
  command: string,
  exe: string | null,
  opt: { code?: string; scene?: string },
) {
  const listener = await listening();
  const status: any = {
    executable: exe,
    installed:
      !!exe &&
      (existsSync(exe) ||
        (existsSync(dirname(exe)) && readdirSync(dirname(exe)).includes(basename(exe)))),
    ffmpeg: Bun.which("ffmpeg"),
    uvx,
    listener,
  };
  if (command === "live" && !listener) throw Error("No listener. Run blender open first.");
  if (command === "live" && opt.code && !opt.scene) throw Error("Supply --scene NAME from status");
  if (uvx)
    try {
      const session = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")).session : "";
      if (listener)
        status.scene = await inspect(
          session,
          opt.scene,
          command === "live" && opt.code ? readFileSync(opt.code, "utf8") : undefined,
        );
      else await connect(async () => true);
      status.mcp = true;
    } catch (e) {
      if (command === "live") throw e;
      status.error = String(e);
      status.mcp = false;
    }
  else if (command === "live") throw Error("Install uvx");
  console.log(JSON.stringify(status));
}

export async function openLive(
  exe: string,
  startup: string[],
  source: string | undefined,
  env: NodeJS.ProcessEnv,
) {
  if (!uvx) throw Error("Install uvx to verify the live connection");
  if (await listening()) throw Error("Port 9876 is busy. Run status and identify the existing session.");
  const session = crypto.randomUUID();
  const gui = Bun.spawn(
    [
      exe,
      ...startup,
      ...(source ? [source] : []),
      "--python",
      join(import.meta.dir, "live.py"),
      "--",
      session,
    ],
    { env, stdio: ["ignore", "ignore", "ignore"] },
  );
  gui.unref();
  const until = Date.now() + 45000;
  while (!(await listening())) {
    if (gui.exitCode || Date.now() > until)
      throw Error("No Blender listener. Check the add-on and console.");
    await Bun.sleep(350);
  }
  const info: any = await inspect(session);
  if (!info.owned) throw Error("Unexpected Blender listener. No edits sent.");
  writeFileSync(state, JSON.stringify({ session }));
  console.log(JSON.stringify(info));
}
