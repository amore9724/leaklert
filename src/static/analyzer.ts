/**
 * Static "possible leak" check.
 *
 * For every allocation (malloc/calloc/realloc/strdup/... and C++ `new`) it asks
 * one question: does *anything* take responsibility for this memory?
 *
 *   - a release:          free(p), delete p, delete[] p
 *   - an RAII owner:      std::unique_ptr<T> u(new T), Foo f = new T (C++ object type)
 *   - a handoff:          returned, stored (field / global / *out / array / alias),
 *                         or passed on to a function that may take ownership
 *   - a cleanup function: user-configured cleanup functions/macros, or
 *                         __attribute__((cleanup)), g_autofree, _cleanup_free_ ...
 *
 * Only when none applies is a "possible leak" reported. It is deliberately
 * lenient (path-insensitive): any release anywhere in the variable's scope counts.
 * Nothing is retained after a run except the returned findings.
 */
import { lex, Tok, Tokens } from './lexer';

export interface StaticOptions {
  cpp: boolean;
  allocators: readonly string[];
  cleanupFunctions: readonly string[];
  cleanupAttributes: readonly string[];
  nonOwningFunctions: readonly string[];
}

export interface Finding {
  /** Offsets into the source text of the allocation expression to highlight. */
  start: number;
  end: number;
  line: number;
  allocator: string;
  variable?: string;
  message: string;
}

export const DEFAULT_OPTIONS: StaticOptions = {
  cpp: true,
  allocators: ['malloc', 'calloc', 'realloc', 'reallocarray', 'strdup', 'strndup', 'wcsdup', 'aligned_alloc'],
  cleanupFunctions: [],
  cleanupAttributes: ['g_autofree', 'g_autoptr', '_cleanup_free_', '_cleanup_', '__cleanup__', 'cleanup'],
  nonOwningFunctions: [
    'strlen', 'strnlen', 'strcmp', 'strncmp', 'strcasecmp', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strchr', 'strrchr', 'strstr', 'strtok',
    'memcpy', 'memmove', 'memset', 'memcmp', 'printf', 'fprintf', 'sprintf', 'snprintf', 'puts', 'fputs', 'fwrite', 'fread', 'fgets',
    'scanf', 'sscanf', 'fscanf', 'atoi', 'atol', 'strtol', 'strtoul', 'strtod', 'sizeof', 'assert', 'toupper', 'tolower',
  ],
};

const CONTROL = new Set(['if', 'while', 'switch', 'for']);
const UNEVALUATED = new Set(['sizeof', 'decltype', 'alignof', '_Alignof', 'typeid', 'noexcept']);
const CASTS = new Set(['static_cast', 'reinterpret_cast', 'const_cast', 'dynamic_cast']);
const RETURNS = new Set(['return', 'co_return', 'throw', 'co_yield']);
const STMT_KEYWORDS = new Set(['else', 'do', 'case', 'default', 'goto']);
const NOT_TYPE = new Set([
  'return', 'co_return', 'throw', 'else', 'do', 'case', 'goto', 'delete', 'new', 'sizeof', 'co_yield', 'co_await',
  'if', 'while', 'for', 'switch', 'default',
]);
const DECL_QUALIFIERS = new Set(['const', 'volatile', 'restrict', '__restrict', '__restrict__']);
const TYPE_KEYWORDS = new Set(['struct', 'class', 'union', 'enum', 'namespace', 'extern']);
const CODE_AFTER_PAREN = new Set(['const', 'noexcept', 'override', 'final', 'mutable', 'throw', 'volatile', '&', '&&', '->', '::']);

const enum Block { Unknown = 0, Code = 1, Other = 2 }

type Context =
  | { kind: 'discarded' }
  | { kind: 'borrowed'; callee: string }
  | { kind: 'handoff' }
  | { kind: 'var'; nameIdx: number; declaredHere: boolean; lhsStart: number };

export function findPossibleLeaks(src: string, options: Partial<StaticOptions> = {}): Finding[] {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  return new Analysis(lex(src), opts).run();
}

class Analysis {
  private readonly n: number;
  /** Index of the matching bracket for ( ) [ ] { }, or -1. */
  private readonly match: Int32Array;
  /** Innermost enclosing `{` for every token, or -1. */
  private readonly parent: Int32Array;
  /** Classification of each `{` token. */
  private readonly block: Uint8Array;
  private readonly allocators: Set<string>;
  private readonly cleanupFns: Set<string>;
  private readonly cleanupAttrs: Set<string>;
  private readonly nonOwning: Set<string>;
  /** identifier -> ascending token indices; built lazily, only when needed. */
  private occurrences: Map<string, number[]> | undefined;

  constructor(private readonly t: Tokens, private readonly opts: StaticOptions) {
    this.n = t.count;
    this.match = new Int32Array(this.n).fill(-1);
    this.parent = new Int32Array(this.n).fill(-1);
    this.block = new Uint8Array(this.n);
    this.allocators = new Set(opts.allocators);
    this.cleanupFns = new Set(opts.cleanupFunctions);
    this.cleanupAttrs = new Set(opts.cleanupAttributes);
    this.nonOwning = new Set(opts.nonOwningFunctions);
    this.buildStructure();
  }

  // ---------------------------------------------------------------- structure

  private buildStructure(): void {
    const t = this.t;
    const stack: number[] = [];
    const braces: number[] = [];
    for (let i = 0; i < this.n; i++) {
      this.parent[i] = braces.length ? braces[braces.length - 1] : -1;
      if (t.kind[i] !== Tok.Punct) continue;
      const c = t.src.charCodeAt(t.start[i]);
      if (t.end[i] - t.start[i] !== 1) continue;
      if (c === 40 || c === 91 || c === 123) { // ( [ {
        stack.push(i);
        if (c === 123) { braces.push(i); this.block[i] = this.classifyBrace(i); }
      } else if (c === 41 || c === 93 || c === 125) { // ) ] }
        const open = c === 41 ? 40 : c === 93 ? 91 : 123;
        // Tolerate unbalanced code: pop to the nearest opener of the same kind.
        let k = stack.length - 1;
        while (k >= 0 && t.src.charCodeAt(t.start[stack[k]]) !== open) k--;
        if (k < 0) continue; // stray closer: ignore
        while (stack.length > k + 1) {
          const dropped = stack.pop()!;
          if (braces.length && braces[braces.length - 1] === dropped) braces.pop();
        }
        const o = stack.pop()!;
        this.match[o] = i; this.match[i] = o;
        if (open === 123) braces.pop();
      }
    }
  }

  /** Is this `{` a block of statements (function body, if/loop body...) or something else? */
  private classifyBrace(b: number): Block {
    const t = this.t;
    const p = b - 1;
    const parentCode = this.parent[b] >= 0 && this.block[this.parent[b]] === Block.Code;
    if (p < 0) return Block.Other;
    if (t.is(p, ')') || t.is(p, ']')) return Block.Code; // function, control, lambda
    if (t.is(p, 'else') || t.is(p, 'do') || t.is(p, 'try')) return Block.Code;
    if (t.is(p, '=') || t.is(p, ',') || t.is(p, '(') || t.is(p, '[') || t.is(p, '{') || t.is(p, '?') || t.is(p, '<') || t.is(p, 'return')) return Block.Other;
    if (t.is(p, ';') || t.is(p, ':')) return parentCode ? Block.Code : Block.Other;
    if (t.is(p, '}')) {
      // `Ctor() : a{1}, b{2} {` -> body after a brace-initialized member.
      const o = this.match[p];
      if (o >= 0 && this.block[o] === Block.Other && t.isIdent(o - 1) && !parentCode) return Block.Code;
      return parentCode ? Block.Code : Block.Other;
    }
    // Identifier/keyword right before `{`: look back through the header.
    for (let k = p, steps = 0; k >= 0 && steps < 64; k--, steps++) {
      if (t.is(k, ';') || t.is(k, '{') || t.is(k, '}')) break;
      const s = t.text(k);
      if (TYPE_KEYWORDS.has(s)) return Block.Other;
      if (s === ')') return Block.Code; // `) const {`, `) -> T {`, `) noexcept {`
      if (!(t.isIdent(k) || CODE_AFTER_PAREN.has(s) || s === '<' || s === '>' || s === '*' || s === ',')) break;
    }
    // `Type name{...}`, `new T{...}`, `Foo{...}`: brace initialization.
    return Block.Other;
  }

  private inCode(i: number): boolean {
    const b = this.parent[i];
    return b >= 0 && this.block[b] === Block.Code;
  }

  // -------------------------------------------------------------------- run

  run(): Finding[] {
    const t = this.t;
    const out: Finding[] = [];
    for (let i = 0; i < this.n; i++) {
      if (t.kind[i] !== Tok.Ident) continue;
      const alloc = this.allocationAt(i);
      if (!alloc) continue;
      if (t.ignoredLines.has(t.line[i])) continue;
      if (!this.inCode(i)) continue; // file/class scope initializers are stored, not leaked
      const f = this.check(i, alloc.end, alloc.name);
      if (f) out.push(f);
    }
    return out;
  }

  /** If token i starts an allocation, return its name and last token index. */
  private allocationAt(i: number): { name: string; end: number } | undefined {
    const t = this.t;
    if (t.is(i, 'new')) {
      if (!this.opts.cpp || t.is(i - 1, 'operator') || t.is(i - 1, '::') && t.is(i - 2, 'operator')) return undefined;
      if (t.is(i + 1, '(')) {
        // placement new `new (buf) T` is not an allocation; `new (std::nothrow) T` is.
        const close = this.match[i + 1];
        const inner = close > 0 ? this.t.src.slice(t.end[i + 1], t.start[close]).replace(/\s+/g, '') : '';
        if (inner !== 'std::nothrow' && inner !== 'nothrow' && inner !== '::std::nothrow') return undefined;
      }
      return { name: 'new', end: this.exprEnd(i) };
    }
    const name = t.text(i);
    if (!this.allocators.has(name) || !t.is(i + 1, '(')) return undefined;
    // member call `obj.malloc(` or foreign namespace `ns::malloc(` is not ours; `std::malloc(` is.
    if (t.is(i - 1, '.') || t.is(i - 1, '->')) return undefined;
    if (t.is(i - 1, '::') && t.isIdent(i - 2) && !t.is(i - 2, 'std')) return undefined;
    // a declaration such as `void *malloc(size_t)` inside a function body
    if (t.is(i - 1, '*') && t.isIdent(i - 2) && !t.is(i - 2, 'return')) {
      const b = this.prevSkipQualifiers(i - 2);
      if (b < 0 || this.isStatementBoundary(b)) return undefined;
    }
    const close = this.match[i + 1];
    return { name, end: close > 0 ? close : i + 1 };
  }

  /** Last token of a `new` expression: stops at ; , ) ] } at depth 0. */
  private exprEnd(i: number): number {
    const t = this.t;
    let k = i + 1;
    for (; k < this.n; k++) {
      if (t.is(k, '(') || t.is(k, '[') || (t.is(k, '{') && this.block[k] !== Block.Code)) {
        if (this.match[k] < 0) return k;
        k = this.match[k];
        continue;
      }
      if (t.is(k, ';') || t.is(k, ',') || t.is(k, ')') || t.is(k, ']') || t.is(k, '}') || t.is(k, '{') || t.is(k, '?') || t.is(k, ':')) return k - 1;
    }
    return this.n - 1;
  }

  // ---------------------------------------------------------------- verdict

  private check(allocIdx: number, allocEnd: number, name: string): Finding | undefined {
    const ctx = this.context(allocIdx);
    switch (ctx.kind) {
      case 'handoff':
        return undefined;
      case 'discarded':
        return this.finding(allocIdx, allocEnd, name, undefined,
          `Possible leak: the result of ${label(name)} is discarded, so the memory can never be released.`);
      case 'borrowed':
        return this.finding(allocIdx, allocEnd, name, undefined,
          `Possible leak: the result of ${label(name)} is only passed to ${ctx.callee}(), which does not take ownership, and is never released.`);
      case 'var': {
        if (this.variableIsReleased(ctx, allocIdx, allocEnd)) return undefined;
        const v = this.t.text(ctx.nameIdx);
        return this.finding(allocIdx, allocEnd, name, v,
          `Possible leak: memory from ${label(name)} stored in '${v}' is never freed, returned, stored elsewhere, passed on, or owned by an RAII object/cleanup function.`);
      }
    }
  }

  private finding(allocIdx: number, allocEnd: number, name: string, variable: string | undefined, message: string): Finding {
    const t = this.t;
    const sameLine = allocEnd < this.n && t.line[allocEnd] === t.line[allocIdx];
    return {
      start: t.start[allocIdx],
      end: sameLine ? t.end[allocEnd] : t.end[allocIdx],
      line: t.line[allocIdx],
      allocator: name,
      variable,
      message,
    };
  }

  /**
   * Walk backward from the allocation to see where its value goes.
   */
  private context(allocIdx: number): Context {
    const t = this.t;
    let afterComma = false;
    for (let j = allocIdx - 1, steps = 0; steps < 4000; steps++) {
      if (j < 0) return { kind: 'discarded' };
      const s = t.kind[j] === Tok.Punct || t.kind[j] === Tok.Ident ? t.text(j) : '';

      // A complete parenthesized/bracketed group to the left: a C cast `(char *)` etc.
      if ((s === ')' || s === ']' || s === '}') && this.match[j] >= 0) { j = this.match[j] - 1; continue; }

      if (s === '(') {
        const q = j - 1;
        const callee = this.calleeName(q);
        if (callee === undefined) { j--; continue; } // grouping paren: transparent
        if (CASTS.has(callee)) { j = this.calleeStart(q) - 1; continue; }
        if (CONTROL.has(callee)) return { kind: 'discarded' };
        if (RETURNS.has(callee)) return { kind: 'handoff' };
        if (UNEVALUATED.has(callee)) return { kind: 'handoff' };
        if (this.isRawPointerDeclarator(q)) return { kind: 'var', nameIdx: q, declaredHere: true, lhsStart: q };
        if (this.cleanupFns.has(callee)) return { kind: 'handoff' };
        if (this.nonOwning.has(callee)) return { kind: 'borrowed', callee };
        return { kind: 'handoff' }; // passed on / constructor of an owning object
      }
      if (s === '{') {
        if (this.block[j] === Block.Code) return { kind: 'discarded' };
        if (this.isRawPointerDeclarator(j - 1)) return { kind: 'var', nameIdx: j - 1, declaredHere: true, lhsStart: j - 1 };
        return { kind: 'handoff' }; // initializer list: stored in an aggregate / RAII object
      }
      if (s === '[') return { kind: 'handoff' }; // lambda init-capture, subscript
      if (s === ';') return { kind: 'discarded' };
      if (s === ':') {
        const q = this.findTernaryQuestion(j);
        if (q < 0) return { kind: 'discarded' }; // label / case
        j = q - 1; continue;
      }
      if (s === ',') { afterComma = true; j--; continue; }
      if (s === '=' && !afterComma) return this.assignmentTarget(j);
      if (s.length === 2 && s.endsWith('=') && s !== '==' && s !== '!=' && s !== '<=' && s !== '>=') return { kind: 'handoff' };
      if (RETURNS.has(s)) return { kind: 'handoff' };
      if (s === 'delete') return { kind: 'handoff' };
      if (STMT_KEYWORDS.has(s)) return { kind: 'discarded' };
      j--; // operators, unary ops, identifiers of macros: keep looking
    }
    return { kind: 'handoff' }; // gave up: never guess a leak
  }

  /** The `=` at index eq assigns our allocation; classify its left-hand side. */
  private assignmentTarget(eq: number): Context {
    const t = this.t;
    const k = eq - 1;
    if (!t.isIdent(k)) return { kind: 'handoff' }; // arr[i] = , (*pp) = , etc: stored
    const prev = k - 1;
    if (t.is(prev, '.') || t.is(prev, '->') || t.is(prev, '::')) return { kind: 'handoff' }; // member / qualified global
    if (RETURNS.has(t.text(prev))) return { kind: 'handoff' }; // return p = malloc(...)

    // Is `k` declared by this statement?  `char *p =`, `auto p =`, `T p =`
    const declared = this.isDeclarator(k);
    if (!declared) {
      // `*p = malloc()` (deref) stores through a pointer.
      if (t.is(prev, '*') && this.isStatementBoundary(prev - 1)) return { kind: 'handoff' };
      return { kind: 'var', nameIdx: k, declaredHere: false, lhsStart: k };
    }
    const declStart = this.statementStart(k);
    if (this.hasCleanupAttribute(declStart, eq)) return { kind: 'handoff' };
    if (this.opts.cpp && !this.declaresRawPointer(declStart, k)) return { kind: 'handoff' }; // RAII object
    return { kind: 'var', nameIdx: k, declaredHere: true, lhsStart: declStart };
  }

  // ------------------------------------------------------ variable release

  private variableIsReleased(ctx: Extract<Context, { kind: 'var' }>, allocIdx: number, allocEnd: number): boolean {
    const t = this.t;
    const name = t.text(ctx.nameIdx);
    const occ = this.occurrencesOf(name);

    let regionStart: number;
    let regionEnd: number;
    if (ctx.declaredHere) {
      regionStart = allocEnd + 1;
      const b = this.parent[ctx.nameIdx];
      regionEnd = b >= 0 && this.match[b] > 0 ? this.match[b] : this.n - 1;
    } else {
      const decl = this.findDeclaration(name, occ, allocIdx);
      if (decl === undefined) return true; // global / member / unknown: treated as stored
      if (decl.cleanup) return true;
      regionStart = decl.blockStart;
      regionEnd = decl.blockEnd;
    }

    for (const r of occ) {
      if (r < regionStart) continue;
      if (r > regionEnd) break;
      if (r >= ctx.lhsStart && r <= allocEnd) continue; // the allocating statement itself
      if (this.isRelease(r)) return true;
    }
    return false;
  }

  /** Does this occurrence of the variable release or hand off the memory? */
  private isRelease(r: number): boolean {
    const t = this.t;
    if (t.is(r - 1, '.') || t.is(r - 1, '->') || t.is(r - 1, '::')) return false; // someone else's member

    // delete p / delete[] p
    if (t.is(r - 1, 'delete')) return true;
    if (t.is(r - 1, ']') && t.is(r - 2, '[') && t.is(r - 3, 'delete')) return true;

    // Look past casts:  (void *)p, (char *)p
    let pv = r - 1;
    while (t.is(pv, ')') && this.match[pv] >= 0 && this.looksLikeCast(this.match[pv], pv)) pv = this.match[pv] - 1;
    if (t.is(pv, '&') && (t.is(pv - 1, '(') || t.is(pv - 1, ',') || t.is(pv - 1, '{'))) pv--; // &p passed as out-param

    const nx = r + 1;
    const endsExpr = t.is(nx, ')') || t.is(nx, ',') || t.is(nx, '}') || t.is(nx, ';');
    if (!endsExpr) return false; // p->x, p[i], *p, p + 1 ... are just uses

    if (RETURNS.has(t.text(pv))) return true;                          // return p;
    if (t.is(pv, '=') || t.is(pv, '?') || t.is(pv, ':')) return true;  // x = p; (stored / aliased)
    if (t.is(pv, '(') || t.is(pv, ',') || t.is(pv, '{')) {
      const open = this.enclosingOpener(pv);
      if (open < 0) return false;
      if (t.is(open, '{')) return this.block[open] !== Block.Code;     // {p, n}: stored in aggregate
      if (t.is(open, '[')) return true;                                // lambda capture
      const callee = this.calleeName(open - 1);
      if (callee === undefined) return false;                           // (p) grouping
      if (RETURNS.has(callee)) return true;                             // return (p);
      if (CONTROL.has(callee) || UNEVALUATED.has(callee)) return false;
      if (this.cleanupFns.has(callee)) return true;
      if (this.nonOwning.has(callee)) return false;
      return true;                                                      // free(p), passed on, RAII ctor
    }
    return false;
  }

  /** Find the declaration of `name` visible at `at`, scanning backward. */
  private findDeclaration(name: string, occ: number[], at: number):
    { blockStart: number; blockEnd: number; cleanup: boolean } | undefined {
    const t = this.t;
    // Enclosing blocks of `at`, innermost first.
    const enclosing = new Set<number>();
    let fnBody = -1;
    for (let b = this.parent[at]; b >= 0; b = this.parent[b]) {
      enclosing.add(b);
      if (this.block[b] === Block.Code) fnBody = b;
    }
    for (let k = lowerBound(occ, at) - 1; k >= 0; k--) {
      const d = occ[k];
      if (fnBody >= 0 && d < fnBody) {
        // Before the function body: maybe a parameter (local copy).
        if (this.isParameter(d, fnBody)) {
          return { blockStart: fnBody, blockEnd: this.match[fnBody] > 0 ? this.match[fnBody] : this.n - 1, cleanup: false };
        }
        return undefined;
      }
      const b = this.parent[d];
      if (b < 0 || !enclosing.has(b)) continue;
      if (!this.isDeclarator(d)) continue;
      const st = this.statementStart(d);
      return {
        blockStart: b,
        blockEnd: this.match[b] > 0 ? this.match[b] : this.n - 1,
        cleanup: this.hasCleanupAttribute(st, d + 1) ||
          (this.opts.cpp && !this.declaresRawPointer(st, d)),
      };
    }
    return undefined;
  }

  private isParameter(d: number, fnBody: number): boolean {
    const t = this.t;
    // the parameter list closes shortly before the body: `) [const ...] {`
    let close = fnBody - 1;
    for (let s = 0; close >= 0 && !t.is(close, ')') && s < 16; s++) close--;
    const open = close >= 0 ? this.match[close] : -1;
    return open >= 0 && d > open && d < close && (t.is(d + 1, ',') || t.is(d + 1, ')') || t.is(d + 1, '='));
  }

  // ---------------------------------------------------------------- helpers

  private occurrencesOf(name: string): number[] {
    if (!this.occurrences) {
      const map = new Map<string, number[]>();
      const t = this.t;
      for (let i = 0; i < this.n; i++) {
        if (t.kind[i] !== Tok.Ident) continue;
        const s = t.text(i);
        let arr = map.get(s);
        if (!arr) map.set(s, arr = []);
        arr.push(i);
      }
      this.occurrences = map;
    }
    return this.occurrences.get(name) ?? [];
  }

  /** Name of the function/constructor whose call paren follows index q, or undefined for a grouping paren. */
  private calleeName(q: number): string | undefined {
    const t = this.t;
    if (q < 0) return undefined;
    if (t.isIdent(q)) return t.text(q);
    if (t.is(q, '>')) { // template call: f<T>( ... ) or static_cast<T>( ... )
      const s = this.calleeStart(q);
      return s >= 0 && t.isIdent(s) ? t.text(s) : '<template>';
    }
    if (t.is(q, ')') || t.is(q, ']')) return '<call>'; // (*fp)(x), arr[i](x), lambda()(x)
    return undefined;
  }

  /** For `name<...>` ending at `>` index q, the index of `name`. */
  private calleeStart(q: number): number {
    const t = this.t;
    if (!t.is(q, '>')) return q;
    let depth = 0;
    for (let k = q; k >= 0; k--) {
      if (t.is(k, '>')) depth++;
      else if (t.is(k, '<') && --depth === 0) return k - 1;
      else if (t.is(k, ';') || t.is(k, '{') || t.is(k, '}')) break;
    }
    return q;
  }

  /** Nearest unmatched ( [ { to the left of index j (inclusive). */
  private enclosingOpener(j: number): number {
    const t = this.t;
    for (let k = j; k >= 0; k--) {
      if ((t.is(k, ')') || t.is(k, ']') || t.is(k, '}')) && this.match[k] >= 0) { k = this.match[k]; continue; }
      if (t.is(k, '(') || t.is(k, '[') || t.is(k, '{')) return k;
      if (t.is(k, ';')) return -1;
    }
    return -1;
  }

  /** For a `:` at j, the matching ternary `?` in the same expression, or -1. */
  private findTernaryQuestion(j: number): number {
    const t = this.t;
    let depth = 0;
    for (let k = j - 1; k >= 0; k--) {
      if ((t.is(k, ')') || t.is(k, ']') || t.is(k, '}')) && this.match[k] >= 0) { k = this.match[k]; continue; }
      if (t.is(k, ':')) depth++;
      else if (t.is(k, '?')) { if (depth === 0) return k; depth--; }
      else if (t.is(k, ';') || t.is(k, '{') || t.is(k, '(') || t.is(k, '}')) return -1;
    }
    return -1;
  }

  private looksLikeCast(open: number, close: number): boolean {
    const t = this.t;
    if (close - open < 2) return false;
    for (let k = open + 1; k < close; k++) {
      if (!(t.isIdent(k) || t.is(k, '*') || t.is(k, '&') || t.is(k, '::') || t.is(k, '<') || t.is(k, '>'))) return false;
    }
    return !this.calleeName(open - 1) || RETURNS.has(t.text(open - 1));
  }

  private isStatementBoundary(k: number): boolean {
    const t = this.t;
    return k < 0 || t.is(k, ';') || t.is(k, '{') || t.is(k, '}') || t.is(k, ')') || t.is(k, ':') || STMT_KEYWORDS.has(t.text(k));
  }

  private prevSkipQualifiers(k: number): number {
    const t = this.t;
    while (k >= 0 && DECL_QUALIFIERS.has(t.text(k))) k--;
    return k - 1;
  }

  /** First token of the statement containing k. */
  private statementStart(k: number): number {
    const t = this.t;
    for (let j = k - 1; j >= 0; j--) {
      if ((t.is(j, ')') || t.is(j, ']')) && this.match[j] >= 0) { j = this.match[j]; continue; }
      if (t.is(j, '}') && this.match[j] >= 0 && this.block[this.match[j]] !== Block.Code) { j = this.match[j]; continue; }
      if (t.is(j, ';') || t.is(j, '{') || t.is(j, '}') || t.is(j, '(')) return j + 1;
    }
    return 0;
  }

  /**
   * Is identifier k the name in a declaration (`T *k`, `auto k`, `T k[`)?
   * Walks back over the type and requires it to start a statement (or a
   * for-init / parameter / declarator list).
   */
  private isDeclarator(k: number): boolean {
    const t = this.t;
    if (!t.isIdent(k)) return false;
    const nx = t.text(k + 1);
    if (!['=', ';', ',', ')', '[', '(', '{', ':'].includes(nx) && !t.isIdent(k + 1)) return false; // ident after: __attribute__ / macro
    let j = k - 1;
    while (j >= 0 && (t.is(j, '*') || t.is(j, '&') || t.is(j, '&&') || DECL_QUALIFIERS.has(t.text(j)))) j--;
    if (j < 0) return false;
    // `char *a, *b` : a later declarator in a list
    if (t.is(j, ',')) return this.enclosingOpener(j) < 0 || this.block[this.enclosingOpener(j)] === Block.Code;
    if (!(t.isIdent(j) || t.is(j, '>'))) return false;
    if (NOT_TYPE.has(t.text(j))) return false;
    // walk back over the type name: idents, ::, template args
    let p = j;
    while (p >= 0) {
      if (t.is(p, '>')) { p = this.calleeStart(p) - 1; continue; }
      if (t.isIdent(p) && !NOT_TYPE.has(t.text(p))) { p--; if (t.is(p, '::')) { p--; } continue; }
      if (t.is(p, '*') || t.is(p, '&')) { p--; continue; } // `const char * const`
      break;
    }
    if (p < 0) return true;
    return t.is(p, ';') || t.is(p, '{') || t.is(p, '}') || t.is(p, '(') || t.is(p, ',') || t.is(p, ':') || t.is(p, ')');
  }

  /** `char *p(` / `int *p{` raw pointer direct-initialization. */
  private isRawPointerDeclarator(q: number): boolean {
    if (!this.t.isIdent(q) || !this.isDeclarator(q)) return false;
    return this.declaresRawPointer(this.statementStart(q), q);
  }

  /** Does the declaration of `nameIdx` (statement starting at `start`) declare a raw pointer? */
  private declaresRawPointer(start: number, nameIdx: number): boolean {
    const t = this.t;
    let sawAuto = false;
    for (let k = start; k < nameIdx; k++) {
      if (t.is(k, '<')) { // template args such as unique_ptr<char*> don't count
        let depth = 0;
        for (; k < nameIdx; k++) {
          if (t.is(k, '<')) depth++;
          else if (t.is(k, '>') && --depth === 0) break;
        }
        continue;
      }
      if (t.is(k, '*')) return true;
      if (t.is(k, 'auto')) sawAuto = true;
    }
    return sawAuto;
  }

  private hasCleanupAttribute(from: number, to: number): boolean {
    const t = this.t;
    for (let k = from; k < to && k < this.n; k++) {
      if (t.isIdent(k) && this.cleanupAttrs.has(t.text(k))) return true;
    }
    return false;
  }
}

function label(name: string): string {
  return name === 'new' ? '`new`' : `${name}()`;
}

function lowerBound(arr: number[], x: number): number {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1; else hi = mid;
  }
  return lo;
}
