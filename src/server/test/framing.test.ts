/**
 * Wire framing between the server and the editor plugin (plugin protocol 5).
 *
 * The defect this guards against KILLED A LIVE EDITOR: the plugin's read loop took
 * 8191-byte chunks off the socket and handed every partial buffer to the engine's
 * JSON parser ("read until it parses"). That parser reads the character after a
 * backslash without an end-of-buffer check and asserts, so an ~8.4 KB
 * `editor_python_run source` whose first chunk ended on the `\` of a `\n` escape was
 * a fatal error on the bridge thread.
 *
 * The fix is explicit framing — one JSON object per line, ended by a line feed, in
 * both directions — so a receiver parses once, when the frame is complete. Pinned here:
 *   1. the encoder: one line, one terminator, never a raw line feed inside;
 *   2. the reply decoder at awkward boundaries (frames of 8190-8193 bytes ending on
 *      a backslash, a multi-byte UTF-8 character cut by a chunk edge, a pretty-printed
 *      legacy reply);
 *   3. a reference model of the plugin's accumulator fed the crashing payload in
 *      8191-byte reads: nothing is offered to a parser until the terminator arrives;
 *   4. the connection end to end against a protocol-5 mock and a protocol-4 mock —
 *      including the refusal that keeps a new server from crashing an old plugin;
 *   5. a source contract over the C++ (it cannot be compiled or run here).
 *
 * No editor: mock bridges on loopback ports.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UnrealConnection } from "../src/bridge/connection.ts";
import {
  FRAME_TERMINATOR,
  FrameError,
  LEGACY_PLUGIN_CHUNK_BYTES,
  LINE_FRAMING_PROTOCOL,
  MAX_COMMAND_FRAME_BYTES,
  ResponseDecoder,
  encodeCommandFrame,
  legacyPluginCrashRisk,
} from "../src/bridge/framing.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const BACKSLASH = 0x5c;

/** Cut `bytes` into pieces of `size` (the last one shorter). */
function slices(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let off = 0; off < bytes.length; off += size) out.push(bytes.slice(off, off + size));
  return out;
}

/** Feed chunks to a decoder; returns the value and how many chunks it took. */
function decodeAll(decoder: ResponseDecoder, chunks: Uint8Array[]): { value: unknown; usedChunks: number } {
  for (let i = 0; i < chunks.length; i++) {
    const out = decoder.push(chunks[i]!);
    if (out.state === "done") return { value: out.value, usedChunks: i + 1 };
  }
  throw new Error("decoder never completed");
}

/**
 * A command whose encoded frame has a JSON backslash at byte index `at` — i.e. the
 * first `at + 1` bytes END on a backslash. `escape` picks the escape that puts it there.
 */
function commandWithBackslashAt(at: number, escape: "newline" | "backslash" | "quote" = "newline") {
  const prefix = `{"type":"editor_python_run","params":{"source":"`;
  const raw = escape === "newline" ? "\n" : escape === "backslash" ? "\\" : '"';
  const source = "a".repeat(at - prefix.length) + raw + "print('tail')";
  const message = { type: "editor_python_run", params: { source }, wait_budget_ms: 57_500 };
  const frame = encodeCommandFrame(message);
  if (frame[at] !== BACKSLASH) throw new Error(`test setup: byte ${at} is ${frame[at]}, not a backslash`);
  return { message, frame, source };
}

// ── 1. encoder ───────────────────────────────────────────────────────────

describe("encodeCommandFrame", () => {
  test("is one line of JSON ended by exactly one line feed", () => {
    const message = {
      type: "editor_python_run",
      params: { source: "line one\nline two\r\n\ttabbed \\ back \"quoted\"   sep 😀 ü" },
      wait_budget_ms: 1000,
    };
    const frame = encodeCommandFrame(message);
    expect(frame[frame.length - 1]).toBe(FRAME_TERMINATOR);
    expect(frame.indexOf(FRAME_TERMINATOR)).toBe(frame.length - 1);
    expect(frame.includes(0x0d)).toBe(false);
    expect(JSON.parse(dec.decode(frame))).toEqual(message);
  });

  test("refuses a command larger than the plugin's frame limit, before anything is sent", () => {
    const tooBig = { type: "x", params: { blob: "a".repeat(MAX_COMMAND_FRAME_BYTES) } };
    expect(() => encodeCommandFrame(tooBig)).toThrow(FrameError);
    try {
      encodeCommandFrame(tooBig);
    } catch (err) {
      expect((err as FrameError).kind).toBe("too_large");
    }
  });
});

// ── 2. reply decoder ─────────────────────────────────────────────────────

describe("ResponseDecoder (line framing)", () => {
  test("frames of 8190-8193 bytes that end on a backslash escape decode once, whatever the chunking", () => {
    for (const total of [8190, 8191, 8192, 8193]) {
      // {"status":"success","result":{"text":"aaa…\\"}}\n  with exactly `total` bytes
      // before the terminator; the JSON string ends in an escaped backslash.
      const head = `{"status":"success","result":{"text":"`;
      const tail = `\\\\"}}`;
      const body = head + "a".repeat(total - head.length - tail.length) + tail;
      expect(enc.encode(body).length).toBe(total);
      const frame = enc.encode(body + "\n");
      const expected = JSON.parse(body);

      for (const size of [1, 2, 3, 7, 4096, 8190, 8191, 8192, 8193, 65536]) {
        const chunks = slices(frame, size);
        const { value, usedChunks } = decodeAll(new ResponseDecoder("line"), chunks);
        expect(value).toEqual(expected);
        expect(usedChunks).toBe(chunks.length); // complete only with the terminator's chunk
      }
    }
  });

  test("a chunk edge directly after a backslash is not a completion point", () => {
    const { frame, message } = commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES - 1);
    const decoder = new ResponseDecoder("line");
    const first = frame.slice(0, LEGACY_PLUGIN_CHUNK_BYTES);
    expect(first[first.length - 1]).toBe(BACKSLASH);
    expect(decoder.push(first).state).toBe("need_more");
    const out = decoder.push(frame.slice(LEGACY_PLUGIN_CHUNK_BYTES));
    expect(out.state).toBe("done");
    expect(out.state === "done" && out.value).toEqual(message);
  });

  test("a multi-byte UTF-8 character cut by a chunk edge survives, at every cut position", () => {
    const value = { status: "success", result: { text: "x😀ü€y", tail: "é".repeat(50) } };
    const frame = enc.encode(JSON.stringify(value) + "\n");
    for (let cut = 1; cut < frame.length; cut++) {
      const decoder = new ResponseDecoder("line");
      const a = decoder.push(frame.slice(0, cut));
      expect(a.state).toBe("need_more");
      const b = decoder.push(frame.slice(cut));
      expect(b.state === "done" && b.value).toEqual(value);
    }
  });

  test("a terminated frame that is not JSON is a protocol error, not 'keep reading'", () => {
    const decoder = new ResponseDecoder("line");
    expect(() => decoder.push(enc.encode(`{"status":"success","result":{"text":"abc\\\n`))).toThrow(FrameError);
  });

  test("an unterminated reply never completes — not on more data, not on close", () => {
    const decoder = new ResponseDecoder("line");
    expect(decoder.push(enc.encode(`{"status":"success","result":{}}`)).state).toBe("need_more");
    expect(decoder.end().state).toBe("need_more");
  });

  test("a reply that outgrows the limit is abandoned with a clear error", () => {
    const decoder = new ResponseDecoder("line", 1024);
    expect(() => decoder.push(enc.encode("a".repeat(2000)))).toThrow(/exceeds 1024 bytes/);
  });
});

describe("ResponseDecoder (legacy plugin: pretty-printed, no terminator)", () => {
  const value = { status: "success", result: { nested: { a: 1 }, list: [{ b: "😀" }, { c: "x\\" }] } };
  const pretty = enc.encode(JSON.stringify(value, null, "\t").replace(/\n/g, "\r\n"));

  test("completes on the final brace at every chunk size, and not on an inner one", () => {
    for (const size of [1, 2, 5, 16, 64, 8191]) {
      const chunks = slices(pretty, size);
      const { value: got, usedChunks } = decodeAll(new ResponseDecoder("legacy"), chunks);
      expect(got).toEqual(value);
      expect(usedChunks).toBe(chunks.length);
    }
  });

  test("also reads a line-framed reply (the first mcp_status is sent before the level is known)", () => {
    const frame = enc.encode(JSON.stringify(value) + "\n");
    for (const size of [1, 9, 8191]) {
      expect(decodeAll(new ResponseDecoder("legacy"), slices(frame, size)).value).toEqual(value);
    }
  });

  test("a reply cut off by the peer closing is not mistaken for a complete one", () => {
    const decoder = new ResponseDecoder("legacy");
    decoder.push(pretty.slice(0, pretty.length - 4));
    expect(decoder.end().state).toBe("need_more");
  });
});

// ── 3. reference model of the plugin's accumulator ───────────────────────

/**
 * TypeScript transliteration of `MCPWire::FFrameAccumulator` + `ParseFrame`
 * (Private/MCPWireFraming.h). The C++ cannot run here; section 5 pins the C++ text
 * to the same rules. `parseAttempts` records every buffer offered to a parser.
 */
class PluginAccumulatorModel {
  private buffer = new Uint8Array(0);
  private scanFrom = 0;
  readonly parseAttempts: Uint8Array[] = [];
  constructor(private readonly maxFrameBytes = MAX_COMMAND_FRAME_BYTES) {}

  append(data: Uint8Array) {
    const next = new Uint8Array(this.buffer.length + data.length);
    next.set(this.buffer, 0);
    next.set(data, this.buffer.length);
    this.buffer = next;
  }

  get buffered(): Uint8Array {
    return this.buffer;
  }

  poll(): { status: "need_more" | "too_large" } | { status: "ready"; frame: Uint8Array } {
    const blank = (b: number) => b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
    while (true) {
      let at = -1;
      for (let i = this.scanFrom; i < this.buffer.length; i++) {
        if (this.buffer[i] === FRAME_TERMINATOR) {
          at = i;
          break;
        }
      }
      if (at === -1) {
        this.scanFrom = this.buffer.length;
        return { status: this.buffer.length > this.maxFrameBytes ? "too_large" : "need_more" };
      }
      if (at > this.maxFrameBytes) return { status: "too_large" };
      let begin = 0;
      let end = at;
      while (begin < end && blank(this.buffer[begin]!)) begin++;
      while (end > begin && blank(this.buffer[end - 1]!)) end--;
      const frame = this.buffer.slice(begin, end);
      this.buffer = this.buffer.slice(at + 1);
      this.scanFrom = 0;
      if (frame.length > 0) return { status: "ready", frame };
    }
  }

  /** ParseFrame: the shape guard runs BEFORE the parser sees the bytes. */
  parse(frame: Uint8Array): unknown {
    if (frame.length < 2 || frame[0] !== 0x7b || frame[frame.length - 1] !== 0x7d) {
      throw new Error("the frame is not a JSON object");
    }
    this.parseAttempts.push(frame);
    return JSON.parse(dec.decode(frame));
  }
}

describe("plugin accumulator (reference model): never parse an incomplete command", () => {
  test("the payload that crashed the editor: an 8.4 KB script whose first 8191-byte read ends on a backslash", () => {
    const { frame, message } = commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES - 1);
    expect(frame.length).toBeGreaterThan(LEGACY_PLUGIN_CHUNK_BYTES);

    const model = new PluginAccumulatorModel();
    const reads = slices(frame, LEGACY_PLUGIN_CHUNK_BYTES);
    expect(reads.length).toBe(2);

    model.append(reads[0]!);
    // This is the buffer the old loop parsed: it ends on the backslash.
    expect(model.buffered[model.buffered.length - 1]).toBe(BACKSLASH);
    expect(model.poll().status).toBe("need_more");
    expect(model.parseAttempts.length).toBe(0);

    model.append(reads[1]!);
    const ready = model.poll();
    expect(ready.status).toBe("ready");
    if (ready.status !== "ready") return;
    expect(model.parse(ready.frame)).toEqual(message);
    expect(model.parseAttempts.length).toBe(1);
    expect(model.poll().status).toBe("need_more");
  });

  test("backslash at every byte index around the read size, every escape kind, every read size nearby", () => {
    for (const escape of ["newline", "backslash", "quote"] as const) {
      for (let at = LEGACY_PLUGIN_CHUNK_BYTES - 4; at <= LEGACY_PLUGIN_CHUNK_BYTES + 3; at++) {
        const { frame, message } = commandWithBackslashAt(at, escape);
        for (const size of [at, at + 1, at + 2, 8190, 8191, 8192, 8193, 1000]) {
          const model = new PluginAccumulatorModel();
          let parsed: unknown;
          for (const read of slices(frame, size)) {
            model.append(read);
            const out = model.poll();
            if (out.status === "ready") parsed = model.parse(out.frame);
          }
          expect(parsed).toEqual(message);
          expect(model.parseAttempts.length).toBe(1);
        }
      }
    }
  });

  test("two commands in one read, and one command across many reads, both come out whole", () => {
    const a = encodeCommandFrame({ type: "ping", params: {} });
    const b = encodeCommandFrame({ type: "mcp_status", params: { note: "ü\n😀" } });
    const both = new Uint8Array(a.length + b.length);
    both.set(a, 0);
    both.set(b, a.length);

    const model = new PluginAccumulatorModel();
    model.append(both);
    const first = model.poll();
    const second = model.poll();
    expect(first.status === "ready" && model.parse(first.frame)).toEqual({ type: "ping", params: {} });
    expect(second.status === "ready" && model.parse(second.frame)).toEqual({
      type: "mcp_status",
      params: { note: "ü\n😀" },
    });
    expect(model.poll().status).toBe("need_more");

    const byteWise = new PluginAccumulatorModel();
    let seen = 0;
    for (const read of slices(b, 1)) {
      byteWise.append(read);
      if (byteWise.poll().status === "ready") seen++;
    }
    expect(seen).toBe(1);
  });

  test("a complete line that is not an object never reaches the parser; an endless one is bounded", () => {
    const model = new PluginAccumulatorModel(64);
    model.append(enc.encode(`{"type":"x","params":{"s":"abc\\\n`)); // complete line ending on a backslash
    const out = model.poll();
    expect(out.status).toBe("ready");
    expect(() => out.status === "ready" && model.parse(out.frame)).toThrow("not a JSON object");
    expect(model.parseAttempts.length).toBe(0);

    model.append(enc.encode("{" + "a".repeat(100)));
    expect(model.poll().status).toBe("too_large");
  });
});

// ── 4. the connection, end to end ────────────────────────────────────────

type Wire = { type: string; params: Record<string, unknown>; wait_budget_ms?: number };

/** Write all of `bytes` on a Bun socket, honouring back-pressure. */
function makeWriter() {
  const pending = new Map<object, { bytes: Uint8Array; off: number }>();
  const pump = (socket: { write(d: Uint8Array): number }) => {
    const p = pending.get(socket);
    if (!p) return;
    while (p.off < p.bytes.length) {
      const n = socket.write(p.bytes.subarray(p.off));
      if (!(n > 0)) return;
      p.off += n;
    }
    pending.delete(socket);
  };
  return {
    send(socket: { write(d: Uint8Array): number }, bytes: Uint8Array) {
      pending.set(socket, { bytes, off: 0 });
      pump(socket);
    },
    pump,
  };
}

/**
 * A mock plugin that speaks protocol 5 the way the C++ does: it buffers per
 * connection, re-cuts what arrives into 8191-byte reads, and parses only complete
 * frames. `partialReadsEndingOnBackslash` counts the buffers the OLD loop would
 * have parsed and died on.
 */
function startLineFramedPlugin(reply: (msg: Wire) => unknown = () => ({ status: "success", result: { ok: true } })) {
  const models = new Map<object, PluginAccumulatorModel>();
  const writer = makeWriter();
  const stats = { received: [] as Wire[], parseAttempts: 0, partialReadsEndingOnBackslash: 0, unterminatedReplies: 0 };
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        models.set(socket, new PluginAccumulatorModel());
      },
      close(socket) {
        models.delete(socket);
      },
      drain(socket) {
        writer.pump(socket);
      },
      data(socket, data) {
        const model = models.get(socket)!;
        for (const read of slices(data, LEGACY_PLUGIN_CHUNK_BYTES)) {
          model.append(read);
          const out = model.poll();
          if (out.status !== "ready") {
            const buffered = model.buffered;
            if (buffered.length > 0 && buffered[buffered.length - 1] === BACKSLASH) {
              stats.partialReadsEndingOnBackslash++;
            }
            continue;
          }
          const msg = model.parse(out.frame) as Wire;
          stats.parseAttempts = stats.parseAttempts + 1;
          const answer =
            msg.type === "mcp_status"
              ? { status: "success", result: { ready: true, protocol: LINE_FRAMING_PROTOCOL } }
              : (stats.received.push(msg), reply(msg));
          // The real plugin pretty-prints and then strips raw CR/LF (EncodeFrame).
          const text = JSON.stringify(answer, null, "\t").replace(/[\r\n]/g, "");
          writer.send(socket, enc.encode(text + "\n"));
        }
      },
    },
  });
  return { port: server.port, stats, stop: () => server.stop(true) };
}

/**
 * A mock of a plugin BELOW protocol 5: parses whatever each data event holds and
 * replies pretty-printed with no terminator. (When `protocol()` is raised to 5 it
 * terminates its replies, standing in for the rebuilt plugin.)
 */
function startLegacyPlugin(protocol: () => number) {
  const received: Wire[] = [];
  const answer = (value: unknown) =>
    protocol() >= LINE_FRAMING_PROTOCOL ? JSON.stringify(value) + "\n" : JSON.stringify(value, null, 2);
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        let msg: Wire;
        try {
          msg = JSON.parse(dec.decode(data));
        } catch {
          return;
        }
        if (msg.type === "mcp_status") {
          socket.write(answer({ status: "success", result: { ready: true, protocol: protocol() } }));
          return;
        }
        received.push(msg);
        socket.write(answer({ status: "success", result: { ok: true } }));
      },
    },
  });
  return { port: server.port, received, stop: () => server.stop(true) };
}

let stopBridge: (() => void) | undefined;
afterEach(() => {
  stopBridge?.();
  stopBridge = undefined;
});

describe("UnrealConnection over line framing (protocol-5 mock)", () => {
  test("the crashing payload goes through: one parse, of the complete command", async () => {
    const plugin = startLineFramedPlugin();
    stopBridge = plugin.stop;
    const conn = new UnrealConnection("127.0.0.1", plugin.port);
    const { source } = commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES - 1);

    const env = await conn.sendCommand("editor_python_run", { source });
    expect(env.status).toBe("success");
    expect(conn.pluginProtocol).toBe(LINE_FRAMING_PROTOCOL);
    expect(plugin.stats.received.length).toBe(1);
    expect(plugin.stats.received[0]!.params.source).toBe(source);
    // The dangerous partial buffer existed on the wire — and nothing parsed it.
    expect(plugin.stats.partialReadsEndingOnBackslash).toBeGreaterThanOrEqual(1);
    expect(plugin.stats.parseAttempts).toBe(2); // mcp_status (boot gate) + the command
  });

  test("a multi-megabyte command and a multi-megabyte reply with multi-byte text arrive intact", async () => {
    const bigReply = { status: "success", result: { text: "é😀\\n\"".repeat(400_000) } };
    const plugin = startLineFramedPlugin(() => bigReply);
    stopBridge = plugin.stop;
    const conn = new UnrealConnection("127.0.0.1", plugin.port);
    const source = "line \\ with \"escapes\"\n€😀\n".repeat(120_000); // ~3.5 MB encoded

    const env = await conn.sendCommand("editor_python_run", { source });
    expect(env as unknown).toEqual(bigReply);
    expect(plugin.stats.received[0]!.params.source).toBe(source);
  });

  test("a command over the frame limit is refused locally with invalid_argument", async () => {
    const plugin = startLineFramedPlugin();
    stopBridge = plugin.stop;
    const conn = new UnrealConnection("127.0.0.1", plugin.port);
    const env = await conn.sendCommand("editor_python_run", { source: "a".repeat(MAX_COMMAND_FRAME_BYTES) });
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("invalid_argument");
    expect(env.error).toContain("was NOT sent");
    expect(plugin.stats.received.length).toBe(0);
  });
});

describe("UnrealConnection against a plugin below protocol 5", () => {
  test("legacyPluginCrashRisk: only a command that spans reads AND has an escape is dangerous", () => {
    const small = encodeCommandFrame({ type: "x", params: { s: "has \\ and \n" } });
    expect(small.length).toBeLessThanOrEqual(LEGACY_PLUGIN_CHUNK_BYTES);
    expect(legacyPluginCrashRisk(small)).toBeNull();

    const bigPlain = encodeCommandFrame({ type: "x", params: { s: "a".repeat(20_000) } });
    expect(legacyPluginCrashRisk(bigPlain)).toBeNull();

    const exactly = commandWithBackslashAt(4000).frame;
    expect(exactly.length).toBeLessThanOrEqual(LEGACY_PLUGIN_CHUNK_BYTES);
    expect(legacyPluginCrashRisk(exactly)).toBeNull();

    expect(legacyPluginCrashRisk(commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES - 1).frame)).toContain("backslash");
    expect(legacyPluginCrashRisk(commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES + 500).frame)).toContain("backslash");
  });

  test("the crashing payload is refused (feature_disabled) and never sent; small and escape-free commands still work", async () => {
    const plugin = startLegacyPlugin(() => 4);
    stopBridge = plugin.stop;
    const conn = new UnrealConnection("127.0.0.1", plugin.port);
    const { source } = commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES - 1);

    const refused = await conn.sendCommand("editor_python_run", { source });
    expect(refused.status).toBe("error");
    expect(refused.error_code).toBe("feature_disabled");
    expect(refused.error).toContain("was NOT sent");
    expect(refused.error).toContain("protocol 4");
    expect(refused.error_hint).toContain("`file`");
    expect(plugin.received.length).toBe(0);

    const small = await conn.sendCommand("editor_python_run", { source: "print('a')\nprint('b')" });
    expect(small.status).toBe("success");
    const plain = await conn.sendCommand("editor_console_exec", { command: "a".repeat(20_000) });
    expect(plain.status).toBe("success");
    expect(plugin.received.map((m) => m.type)).toEqual(["editor_python_run", "editor_console_exec"]);
    expect(conn.pluginProtocol).toBe(4);
  });

  test("the level is re-read before refusing: after the plugin is rebuilt the same call is sent", async () => {
    let level = 4;
    const plugin = startLegacyPlugin(() => level);
    stopBridge = plugin.stop;
    const conn = new UnrealConnection("127.0.0.1", plugin.port);
    const { source } = commandWithBackslashAt(LEGACY_PLUGIN_CHUNK_BYTES - 1);

    expect((await conn.sendCommand("editor_python_run", { source })).error_code).toBe("feature_disabled");
    level = LINE_FRAMING_PROTOCOL; // "rebuilt" — no transport error told the connection
    expect(conn.pluginProtocol).toBe(4);
    const sent = await conn.sendCommand("editor_python_run", { source });
    expect(sent.status).toBe("success");
    expect(conn.pluginProtocol).toBe(LINE_FRAMING_PROTOCOL);
    expect(plugin.received.length).toBe(1);
    expect(plugin.received[0]!.params.source).toBe(source);
  });
});

// ── 5. source contract over the C++ ──────────────────────────────────────

describe("plugin source contract (C++ is not compiled here)", () => {
  const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
  const runnable = readFileSync(join(PLUGIN, "Private", "MCPServerRunnable.cpp"), "utf8");
  const framing = readFileSync(join(PLUGIN, "Private", "MCPWireFraming.h"), "utf8");
  const stateH = readFileSync(join(PLUGIN, "Public", "MCPEditorState.h"), "utf8");
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  test("the socket loop never touches the JSON parser or decodes a partial buffer", () => {
    const src = code(runnable);
    expect(src).not.toContain("FJsonSerializer::Deserialize");
    expect(src).not.toContain("TJsonReaderFactory");
    expect(src).not.toContain("UTF8_TO_TCHAR");
    // One parse site, fed by the accumulator's complete frames only.
    expect(src.match(/MCPWire::ParseFrame\(/g)?.length).toBe(1);
    expect(src.match(/Frames\.Poll\(/g)?.length).toBe(1);
    expect(src).toMatch(/Status == MCPWire::EFrameStatus::Ready\)\s*\{\s*const bool bKeepConnection = HandleFrame\(Socket, Frame\);/);
  });

  test("the parser is guarded: a frame must end in '}' BEFORE Deserialize sees it", () => {
    const src = code(framing);
    const guard = src.indexOf("Frame.Last() != '}'");
    const parse = src.indexOf("FJsonSerializer::Deserialize");
    expect(guard).toBeGreaterThan(-1);
    expect(parse).toBeGreaterThan(guard);
    expect(src.match(/FJsonSerializer::Deserialize/g)?.length).toBe(1);
  });

  test("terminator, frame limit and protocol level agree with the server", () => {
    expect(framing).toContain("constexpr uint8 FrameTerminator = 0x0A;");
    expect(FRAME_TERMINATOR).toBe(0x0a);
    const limit = framing.match(/constexpr int32 MaxCommandFrameBytes = (\d+) \* 1024 \* 1024;/);
    expect(Number(limit![1]) * 1024 * 1024).toBe(MAX_COMMAND_FRAME_BYTES);
    const level = Number(stateH.match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(LINE_FRAMING_PROTOCOL);
  });

  test("replies are sent through EncodeFrame, which strips raw CR/LF and appends the terminator", () => {
    const src = code(runnable);
    expect(src).toContain("MCPWire::EncodeFrame(Json, Bytes);");
    expect(src).not.toMatch(/Socket\.Send\((?!Bytes\.GetData\(\))/);
    const encode = code(framing).slice(code(framing).indexOf("inline void EncodeFrame"));
    expect(encode).toContain("if (Byte != '\\n' && Byte != '\\r')");
    expect(encode).toContain("OutBytes.Add(FrameTerminator);");
  });

  test("an unterminated command is answered with an explicit error that names the protocol", () => {
    expect(runnable).toContain("Unterminated command:");
    expect(runnable).toContain("UnterminatedFrameBudgetSeconds");
    expect(runnable).toContain('TEXT("protocol_mismatch")');
    expect(runnable).toContain("Command frame larger than");
  });
});
