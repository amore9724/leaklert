/**
 * Streaming reader for Valgrind's XML output (--xml=yes, protocol 4).
 *
 * The report can be many megabytes for a large program, so it is never loaded
 * whole: the file is read in 64 KiB chunks and only one `<error>` element is
 * held in memory at a time. Reading stops after `maxErrors` errors.
 */
import { createReadStream, promises as fsp } from 'fs';
import { join } from 'path';

export interface VgFrame {
  fn?: string;
  obj?: string;
  dir?: string;
  file?: string;
  line?: number;
}

export interface VgError {
  kind: string;
  what: string;
  leakedBytes?: number;
  stack: VgFrame[];
  auxwhat?: string;
  auxStack?: VgFrame[];
}

export const LEAK_KINDS = new Set([
  'Leak_DefinitelyLost', 'Leak_IndirectlyLost', 'Leak_PossiblyLost', 'Leak_StillReachable',
]);

/** Splits arbitrary text chunks into complete `<error>...</error>` blocks. */
export class ErrorBlockSplitter {
  private buf = '';

  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    for (;;) {
      const s = this.buf.indexOf('<error>');
      if (s < 0) {
        // Keep only a tail long enough to hold a split "<error>" tag.
        if (this.buf.length > 16) this.buf = this.buf.slice(-16);
        return out;
      }
      const e = this.buf.indexOf('</error>', s);
      if (e < 0) {
        if (s > 0) this.buf = this.buf.slice(s);
        return out;
      }
      out.push(this.buf.slice(s, e + 8));
      this.buf = this.buf.slice(e + 8);
    }
  }
}

export async function readValgrindXml(file: string, maxErrors: number): Promise<{ errors: VgError[]; truncated: boolean }> {
  const errors: VgError[] = [];
  const splitter = new ErrorBlockSplitter();
  const stream = createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  let truncated = false;
  try {
    for await (const chunk of stream) {
      for (const block of splitter.push(chunk as string)) {
        if (errors.length >= maxErrors) { truncated = true; break; }
        errors.push(parseErrorBlock(block));
      }
      if (truncated) break;
    }
  } finally {
    stream.destroy();
  }
  return { errors, truncated };
}

/**
 * Reads every `*.xml` report in `dir` (one per traced process), in order,
 * sharing one `maxErrors` budget. Throws if the directory holds no report.
 */
export async function readValgrindXmlDir(dir: string, maxErrors: number):
  Promise<{ errors: VgError[]; truncated: boolean; processes: number }> {
  const files = (await fsp.readdir(dir)).filter(f => f.endsWith('.xml')).sort();
  if (files.length === 0) throw new Error(`no Valgrind XML report in ${dir}`);
  const errors: VgError[] = [];
  let truncated = false;
  for (const f of files) {
    const r = await readValgrindXml(join(dir, f), maxErrors - errors.length);
    errors.push(...r.errors);
    if (r.truncated || errors.length >= maxErrors) { truncated = r.truncated || f !== files[files.length - 1]; break; }
  }
  return { errors, truncated, processes: files.length };
}

export function parseErrorBlock(xml: string): VgError {
  const kind = tag(xml, 'kind') ?? 'Unknown';
  const xwhat = tag(xml, 'xwhat');
  const what = xwhat !== undefined ? (tag(xwhat, 'text') ?? '') : (tag(xml, 'what') ?? '');
  const leaked = xwhat !== undefined ? tag(xwhat, 'leakedbytes') : undefined;
  const stacks = allTags(xml, 'stack');
  const auxwhat = tag(xml, 'auxwhat');
  return {
    kind,
    what: decode(what).trim(),
    leakedBytes: leaked !== undefined ? Number(leaked) : undefined,
    stack: stacks[0] ? parseFrames(stacks[0]) : [],
    auxwhat: auxwhat !== undefined ? decode(auxwhat).trim() : undefined,
    auxStack: stacks[1] ? parseFrames(stacks[1]) : undefined,
  };
}

function parseFrames(stack: string): VgFrame[] {
  return allTags(stack, 'frame').map(f => {
    const line = tag(f, 'line');
    const fr: VgFrame = {};
    const fn = tag(f, 'fn'); if (fn !== undefined) fr.fn = decode(fn);
    const obj = tag(f, 'obj'); if (obj !== undefined) fr.obj = decode(obj);
    const dir = tag(f, 'dir'); if (dir !== undefined) fr.dir = decode(dir);
    const file = tag(f, 'file'); if (file !== undefined) fr.file = decode(file);
    if (line !== undefined && /^\d+$/.test(line)) fr.line = Number(line);
    return fr;
  });
}

function tag(xml: string, name: string): string | undefined {
  const open = `<${name}>`;
  const s = xml.indexOf(open);
  if (s < 0) return undefined;
  const e = xml.indexOf(`</${name}>`, s);
  if (e < 0) return undefined;
  return xml.slice(s + open.length, e);
}

function allTags(xml: string, name: string): string[] {
  const open = `<${name}>`;
  const close = `</${name}>`;
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const s = xml.indexOf(open, i);
    if (s < 0) return out;
    const e = xml.indexOf(close, s);
    if (e < 0) return out;
    out.push(xml.slice(s + open.length, e));
    i = e + close.length;
  }
}

function decode(s: string): string {
  return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => {
    switch (e) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return "'";
      default: return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    }
  });
}
