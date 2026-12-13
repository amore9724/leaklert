/**
 * Maps Valgrind errors onto source locations in the workspace.
 *
 * The diagnostic is placed on the first stack frame that lives in the
 * workspace: for a leak that's the line in *your* code that called the
 * allocator (malloc/strdup/new...), not the allocator inside libc.
 */
import { isInside } from './paths';
import { LEAK_KINDS, VgError, VgFrame } from './xml';

export interface Loc {
  path: string;
  /** 1-based, as reported by Valgrind. */
  line: number;
  fn?: string;
}

export interface MappedError {
  error: VgError;
  location: Loc;
  /** Remaining frames of the call stack that resolve to files (for related info). */
  stack: Loc[];
  auxStack: Loc[];
  /** The function that allocated (e.g. malloc), if the top frame is outside the workspace. */
  allocator?: string;
}

export interface MapOptions {
  /** Converts a path from the report (Linux path) to a host path, or undefined. */
  toHost: (p: string) => string | undefined;
  workspaceRoots: string[];
  windows: boolean;
  includeStillReachable: boolean;
  includeMemoryErrors: boolean;
}

export function mapErrors(errors: VgError[], o: MapOptions): { mapped: MappedError[]; unmapped: number; skipped: number } {
  const mapped: MappedError[] = [];
  let unmapped = 0;
  let skipped = 0;
  for (const err of errors) {
    const isLeak = LEAK_KINDS.has(err.kind);
    if ((err.kind === 'Leak_StillReachable' && !o.includeStillReachable) || (!isLeak && !o.includeMemoryErrors)) {
      skipped++;
      continue;
    }
    const frames = err.stack.map(f => resolve(f, o));
    const idx = frames.findIndex(f => f !== undefined && o.workspaceRoots.some(r => isInside(f.path, r, o.windows)));
    if (idx < 0) { unmapped++; continue; }
    const top = err.stack[0];
    mapped.push({
      error: err,
      location: frames[idx]!,
      stack: frames.slice(idx + 1).filter((f): f is Loc => f !== undefined),
      auxStack: (err.auxStack ?? []).map(f => resolve(f, o)).filter((f): f is Loc => f !== undefined),
      allocator: idx > 0 ? top?.fn : undefined,
    });
  }
  return { mapped, unmapped, skipped };
}

function resolve(f: VgFrame, o: MapOptions): Loc | undefined {
  if (!f.file || !f.line) return undefined;
  const raw = f.file.startsWith('/') || !f.dir ? f.file : `${f.dir.replace(/\/+$/, '')}/${f.file}`;
  const host = o.toHost(raw);
  return host ? { path: host, line: f.line, fn: f.fn } : undefined;
}

export function describe(m: MappedError): string {
  const e = m.error;
  const what = e.what.replace(/\s+in loss record \d+ of \d+$/, '');
  const via = m.allocator && LEAK_KINDS.has(e.kind) ? ` (allocated by ${m.allocator})` : '';
  return `Valgrind: ${what}${via}`;
}
