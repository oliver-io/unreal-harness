/**
 * Wire framing between this server and the editor plugin — pure functions of bytes,
 * no sockets (the C++ mirror is `Private/MCPWireFraming.h`).
 *
 * PLUGIN PROTOCOL 5 — line framing, both directions:
 *   one frame = one UTF-8 JSON object on a single line, ended by ONE line feed.
 *   The line feed is the only thing that says "the message is complete". A receiver
 *   buffers until it arrives and then decodes and parses exactly once.
 *
 * Why it exists. Up to protocol 4 neither side framed anything: each end re-parsed
 * the accumulated buffer after every chunk and treated "it parses" as "it is
 * complete". On the plugin side that is fatal — the engine's JSON reader reads the
 * character after a backslash without an end-of-buffer check and ASSERTS, so a
 * command whose receive chunk (8191 bytes) happened to end on a JSON backslash
 * killed the editor. On this side it was only wasteful (a multi-megabyte reply was
 * decoded and parsed once per chunk).
 *
 * Talking to an OLDER plugin (protocol <= 4), which still parses partial buffers:
 *   - commands are sent the same way (a trailing line feed is whitespace to it);
 *   - replies are read the old way ({@link ResponseDecoder} in `legacy` mode);
 *   - a command that could hit the crash is REFUSED before it is sent
 *     ({@link legacyPluginCrashRisk}).
 */

/** The frame terminator: one line feed. */
export const FRAME_TERMINATOR = 0x0a;

/** First plugin protocol level that frames both directions with a line feed. */
export const LINE_FRAMING_PROTOCOL = 5;

/** Largest command frame the plugin accepts (bytes, terminator excluded). Mirrors `MCPWire::MaxCommandFrameBytes`. */
export const MAX_COMMAND_FRAME_BYTES = 16 * 1024 * 1024;

/** Largest reply this server will buffer before giving up on the connection. */
export const MAX_RESPONSE_FRAME_BYTES = 512 * 1024 * 1024;

/**
 * The receive chunk of a protocol <= 4 plugin (`Recv(Buffer, 8191)`). A command no
 * longer than this arrives in one read on loopback and is parsed once, whole.
 */
export const LEGACY_PLUGIN_CHUNK_BYTES = 8191;

const BACKSLASH = 0x5c;
const CARRIAGE_RETURN = 0x0d;

export class FrameError extends Error {
  constructor(
    message: string,
    readonly kind: "too_large" | "malformed",
  ) {
    super(message);
    this.name = "FrameError";
  }
}

/**
 * Encode one command frame: compact JSON, UTF-8, one line feed.
 * `JSON.stringify` never emits a raw line feed (inside a string it is written as
 * the two characters `\` `n`), which is what makes the terminator unambiguous; that
 * is asserted rather than assumed.
 */
export function encodeCommandFrame(message: unknown): Uint8Array {
  const json = JSON.stringify(message);
  if (typeof json !== "string") {
    throw new FrameError("command is not JSON-serializable", "malformed");
  }
  const body = new TextEncoder().encode(json);
  if (body.length > MAX_COMMAND_FRAME_BYTES) {
    throw new FrameError(
      `command is ${body.length} bytes; the editor bridge accepts at most ${MAX_COMMAND_FRAME_BYTES} bytes per command`,
      "too_large",
    );
  }
  if (body.includes(FRAME_TERMINATOR)) {
    throw new FrameError("serialized command contains a raw line feed", "malformed");
  }
  const frame = new Uint8Array(body.length + 1);
  frame.set(body, 0);
  frame[body.length] = FRAME_TERMINATOR;
  return frame;
}

/**
 * Null when the encoded frame is safe to send to a plugin older than
 * {@link LINE_FRAMING_PROTOCOL}; otherwise why it is not.
 *
 * That plugin parses its receive buffer after every read. The engine's JSON reader
 * crashes the editor when the text it is given ends right after a backslash, so the
 * dangerous command is one that (a) does not fit in a single read — it WILL be
 * parsed partially — and (b) contains a backslash a read boundary can land on.
 * Read boundaries are not ours to choose, so any such command is refused.
 */
export function legacyPluginCrashRisk(frame: Uint8Array): string | null {
  if (frame.length <= LEGACY_PLUGIN_CHUNK_BYTES) return null;
  if (!frame.includes(BACKSLASH)) return null;
  return (
    `the command is ${frame.length} bytes and contains JSON escapes; a plugin below protocol ` +
    `${LINE_FRAMING_PROTOCOL} parses each ${LEGACY_PLUGIN_CHUNK_BYTES}-byte read on its own, and the engine's ` +
    `JSON reader crashes the editor when a read ends on a backslash`
  );
}

export type ResponseFraming = "line" | "legacy";

export type DecodeResult =
  | { state: "need_more" }
  | { state: "done"; value: unknown };

/**
 * Accumulates reply bytes and says when ONE complete reply is present.
 *
 * `line` (plugin protocol >= 5): complete when the line feed arrives; the bytes
 * before it are decoded and parsed once. A terminated frame that does not parse is
 * a protocol error ({@link FrameError}), never "keep reading".
 *
 * `legacy` (older plugin, or level not known yet): the plugin sends pretty-printed
 * JSON with no terminator and keeps the connection open, so completeness can only
 * be inferred — a parse is attempted when the buffer ends in `}` (ignoring trailing
 * blanks) and a failure means "keep reading". It also reads a protocol-5 reply
 * correctly, which is what lets the first `mcp_status` (sent before the level is
 * known) work against either plugin.
 *
 * Bytes are only decoded at the moment of a parse attempt, on the whole buffer, so
 * a multi-byte UTF-8 character split across two chunks is never seen half-way.
 */
export class ResponseDecoder {
  private chunks: Uint8Array[] = [];
  private total = 0;

  constructor(
    readonly framing: ResponseFraming,
    private readonly maxBytes: number = MAX_RESPONSE_FRAME_BYTES,
  ) {}

  get bufferedBytes(): number {
    return this.total;
  }

  /** Feed one received chunk. Throws {@link FrameError} on an oversized or malformed frame. */
  push(chunk: Uint8Array): DecodeResult {
    if (chunk.length === 0) return { state: "need_more" };

    if (this.framing === "line") {
      const at = chunk.indexOf(FRAME_TERMINATOR);
      if (at === -1) {
        this.append(chunk);
        return { state: "need_more" };
      }
      // Bytes after the terminator belong to nothing: one reply per command.
      this.append(chunk.subarray(0, at));
      return { state: "done", value: this.parseAll() };
    }

    this.append(chunk);
    return this.tryLegacy();
  }

  /**
   * The peer closed. A legacy reply may be complete without having "looked"
   * complete on the last chunk; a line-framed reply without its terminator is
   * truncated by definition.
   */
  end(): DecodeResult {
    if (this.framing === "line" || this.total === 0) return { state: "need_more" };
    try {
      return { state: "done", value: this.parseAll() };
    } catch {
      return { state: "need_more" };
    }
  }

  private append(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.total += chunk.length;
    if (this.total > this.maxBytes) {
      throw new FrameError(
        `reply exceeds ${this.maxBytes} bytes without completing — connection abandoned`,
        "too_large",
      );
    }
    this.chunks.push(chunk);
  }

  private tryLegacy(): DecodeResult {
    const last = this.lastSignificantByte();
    if (last !== 0x7d /* } */) return { state: "need_more" };
    try {
      return { state: "done", value: this.parseAll() };
    } catch {
      return { state: "need_more" }; // a `}` that closes an inner object — keep reading
    }
  }

  private lastSignificantByte(): number {
    for (let c = this.chunks.length - 1; c >= 0; c--) {
      const chunk = this.chunks[c]!;
      for (let i = chunk.length - 1; i >= 0; i--) {
        const b = chunk[i]!;
        if (b !== 0x20 && b !== 0x09 && b !== FRAME_TERMINATOR && b !== CARRIAGE_RETURN) return b;
      }
    }
    return 0;
  }

  private parseAll(): unknown {
    const bytes = concat(this.chunks, this.total);
    // Collapse so a later attempt does not re-concatenate what is already joined.
    this.chunks = bytes.length > 0 ? [bytes] : [];
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new FrameError("reply is not valid UTF-8", "malformed");
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new FrameError(
        `reply is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
        "malformed",
      );
    }
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
