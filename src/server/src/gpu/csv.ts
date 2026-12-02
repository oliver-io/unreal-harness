/**
 * Parser for the engine CSV profiler's output file (FCsvProfiler, UE 5.7
 * Core/Private/ProfilingDebugging/CsvProfiler.cpp — FCsvStreamWriter):
 *
 *   EVENTS,<stat>,<stat>,...            header row (first column is the frame's events)
 *   <events>,<v>,<v>,...                one row per captured frame
 *   ...
 *   EVENTS,<stat>,<stat>,...            the same header again at the end (FCsvStreamWriter::Finalize)
 *   [HasHeaderRowAtEnd],1,[Key],Value,...,[Commandline],...   metadata, Commandline last
 *
 * COLUMNS GROW DURING A CAPTURE. The first header lists the series visible when the first row
 * was written (FCsvStreamWriter::FinalizeNextRow, CsvProfiler.cpp:2875-2885); a series that first
 * reports later (a new tick, a stat registered mid-capture) is APPENDED as a new column, so later
 * rows are longer than the first header; the trailing EVENTS header is the complete list
 * (FCsvStreamWriter::Finalize, CsvProfiler.cpp:2955-2970; HasHeaderRowAtEnd) and the first one is a
 * prefix of it. So the parser uses the LAST header row it finds and aligns every row from the
 * START (field 1 = column 0); a row shorter than that header had not seen the later series yet
 * and is padded with 0. (Before GAP-126 rows were aligned from the end against the first header:
 * every row that had grown was read shifted by the appended columns.) The events cell never
 * contains a comma (WriteSemicolonSeparatedStringList, CsvProfiler.cpp:1730-1740). A `.csv.gz`
 * (csv.CompressionMode=1) is gunzipped first.
 *
 * GPU pass timings are the "GPU/<stat>" columns: per frame, the EXCLUSIVE busy+wait ms of
 * every GPU stat on graphics queue 0, and "GPU/Unaccounted" for the queue time no stat
 * covered (RHI/Private/GPUProfiler.cpp:1660-1693, 1426-1427).
 */

import { gunzipSync } from "node:zlib";

export interface CsvCapture {
  /** Stat column names, without the leading EVENTS column. */
  columns: string[];
  /** One numeric row per captured frame, aligned with `columns`. */
  rows: number[][];
  metadata: Record<string, string>;
}

/** Decode a capture file's bytes (gzip detected by its magic number). */
export function decodeCsvBytes(bytes: Uint8Array): string {
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const raw = isGzip ? gunzipSync(bytes) : bytes;
  return new TextDecoder("utf-8").decode(raw);
}

function parseMetadataLine(fields: string[], into: Record<string, string>): void {
  for (let i = 0; i < fields.length; i++) {
    const m = fields[i]!.match(/^\[(.*)\]$/);
    if (!m) continue;
    const key = m[1]!;
    if (key === "Commandline") {
      // Always last; it may contain commas of its own.
      into[key] = fields.slice(i + 1).join(",");
      return;
    }
    into[key] = fields[i + 1] ?? "";
    i++;
  }
}

/** Parse CSV profiler text. Throws when there is no header row. */
export function parseCsvProfile(text: string): CsvCapture {
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  if (i >= lines.length) throw new Error("the CSV capture is empty");
  const first = lines[i]!.split(",");
  if (first[0]!.trim() !== "EVENTS") {
    throw new Error(`the CSV capture has no EVENTS header row (first line starts '${first[0]!.slice(0, 40)}')`);
  }
  // The column list: the LAST EVENTS header (complete; the first is its prefix).
  let header = first;
  const dataFields: string[][] = [];
  const metadata: Record<string, string> = {};
  for (i = i + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const fields = line.split(",");
    if (fields[0]!.trim() === "EVENTS") {
      if (fields.length >= header.length) header = fields;
      continue;
    }
    if (fields[0]!.startsWith("[")) {
      parseMetadataLine(fields, metadata);
      continue;
    }
    dataFields.push(fields);
  }
  const columns = header.slice(1).map((c) => c.trim());
  const rows: number[][] = [];
  for (const fields of dataFields) {
    if (fields.length > columns.length + 1) continue; // wider than every header: not a row of this capture
    const values = new Array<number>(columns.length).fill(0);
    for (let c = 0; c + 1 < fields.length; c++) {
      const v = Number(fields[c + 1]);
      values[c] = Number.isFinite(v) ? v : 0;
    }
    rows.push(values);
  }
  return { columns, rows, metadata };
}

export interface GpuPassSeries {
  /** pass name (the stat name after "GPU/") → per-frame exclusive ms, frames with GPU data only. */
  passes: Record<string, number[]>;
  /** Passes whose every value was 0 in the window (listed, not returned as series). */
  zero_passes: string[];
  /** Frames in the capture. */
  rows: number;
  /** Frames that carried any GPU value (end-of-pipe stats trail the frame by a few frames). */
  rows_with_gpu: number;
  /** Number of "GPU/*" columns in the capture (0 = the GPU stats never reached the CSV). */
  gpu_columns: number;
}

/** The "GPU/<stat>" columns of a capture, restricted to the frames that carried GPU data. */
export function gpuPassSeries(capture: CsvCapture): GpuPassSeries {
  const gpuIdx: { name: string; idx: number }[] = [];
  capture.columns.forEach((c, idx) => {
    if (c.startsWith("GPU/") && c.length > 4) gpuIdx.push({ name: c.slice(4), idx });
  });
  const withGpu = capture.rows.filter((r) => gpuIdx.some(({ idx }) => (r[idx] ?? 0) > 0));
  const passes: Record<string, number[]> = {};
  const zero: string[] = [];
  for (const { name, idx } of gpuIdx) {
    const series = withGpu.map((r) => r[idx] ?? 0);
    if (series.some((v) => v > 0)) passes[name] = series;
    else zero.push(name);
  }
  return {
    passes,
    zero_passes: zero.sort(),
    rows: capture.rows.length,
    rows_with_gpu: withGpu.length,
    gpu_columns: gpuIdx.length,
  };
}
