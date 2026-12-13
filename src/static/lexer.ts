/**
 * Compact C/C++ tokenizer.
 *
 * Tokens are stored as offsets in typed arrays instead of objects, so a 1 MB
 * source file costs roughly 9 bytes per token and creates no per-token garbage.
 * Comments, string/char literals (including C++11 raw strings) and preprocessor
 * lines are skipped. The lexer never throws: anything unrecognised becomes a
 * one-character punctuation token, so half-typed code is still tokenized.
 */

export const enum Tok {
  Ident = 1,
  Number = 2,
  String = 3,
  Char = 4,
  Punct = 5,
}

const IGNORE_LINE = /leaklert-ignore(?!-next-line)/;
const IGNORE_NEXT = /leaklert-ignore-next-line/;

export class Tokens {
  count = 0;
  kind: Uint8Array;
  start: Uint32Array;
  end: Uint32Array;
  /** 0-based line of each token. */
  line: Uint32Array;
  /** Lines carrying a `leaklert-ignore` comment (or the line after `-next-line`). */
  readonly ignoredLines = new Set<number>();

  constructor(readonly src: string, capacity: number) {
    this.kind = new Uint8Array(capacity);
    this.start = new Uint32Array(capacity);
    this.end = new Uint32Array(capacity);
    this.line = new Uint32Array(capacity);
  }

  push(kind: Tok, start: number, end: number, line: number): void {
    if (this.count === this.kind.length) this.grow();
    const i = this.count++;
    this.kind[i] = kind;
    this.start[i] = start;
    this.end[i] = end;
    this.line[i] = line;
  }

  private grow(): void {
    const cap = Math.max(16, this.kind.length * 2);
    const k = new Uint8Array(cap); k.set(this.kind); this.kind = k;
    const s = new Uint32Array(cap); s.set(this.start); this.start = s;
    const e = new Uint32Array(cap); e.set(this.end); this.end = e;
    const l = new Uint32Array(cap); l.set(this.line); this.line = l;
  }

  text(i: number): string {
    if (i < 0 || i >= this.count) return '';
    return this.src.slice(this.start[i], this.end[i]);
  }

  /** True if token i is exactly `s` (no substring allocation). */
  is(i: number, s: string): boolean {
    if (i < 0 || i >= this.count) return false;
    const st = this.start[i];
    if (this.end[i] - st !== s.length) return false;
    return this.src.startsWith(s, st);
  }

  isIdent(i: number): boolean {
    return i >= 0 && i < this.count && this.kind[i] === Tok.Ident;
  }
}

const isIdStart = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || c > 127;
const isIdPart = (c: number) => isIdStart(c) || (c >= 48 && c <= 57);
const isDigit = (c: number) => c >= 48 && c <= 57;

// Multi-character punctuators we care to keep whole. `<` / `>` / `>>` are left
// as single characters so template brackets stay balanced.
const PUNCT3 = ['<<=', '>>=', '...', '->*'];
const PUNCT2 = ['->', '::', '==', '!=', '<=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '&&', '||', '++', '--', '<<'];

export function lex(src: string): Tokens {
  // Rough capacity guess: ~1 token per 4 chars; grows if needed.
  const toks = new Tokens(src, Math.max(64, src.length >> 2));
  const n = src.length;
  let i = 0;
  let line = 0;
  let atLineStart = true; // only whitespace seen since last newline

  const markComment = (text: string) => {
    if (IGNORE_NEXT.test(text)) toks.ignoredLines.add(line + 1);
    else if (IGNORE_LINE.test(text)) toks.ignoredLines.add(line);
  };

  while (i < n) {
    const c = src.charCodeAt(i);

    // newline / whitespace
    if (c === 10) { line++; i++; atLineStart = true; continue; }
    if (c === 32 || c === 9 || c === 13 || c === 11 || c === 12) { i++; continue; }

    // line continuation outside preprocessor
    if (c === 92 /* \ */ && (src.charCodeAt(i + 1) === 10 || (src.charCodeAt(i + 1) === 13 && src.charCodeAt(i + 2) === 10))) {
      i += src.charCodeAt(i + 1) === 13 ? 3 : 2; line++; continue;
    }

    // comments
    if (c === 47 /* / */) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        let j = i + 2;
        while (j < n && src.charCodeAt(j) !== 10) {
          if (src.charCodeAt(j) === 92 && src.charCodeAt(j + 1) === 10) { j += 2; line++; continue; }
          j++;
        }
        markComment(src.slice(i, j));
        i = j; continue;
      }
      if (d === 42) {
        const startLine = line;
        let j = i + 2;
        while (j < n && !(src.charCodeAt(j) === 42 && src.charCodeAt(j + 1) === 47)) {
          if (src.charCodeAt(j) === 10) line++;
          j++;
        }
        const text = src.slice(i, Math.min(n, j + 2));
        if (IGNORE_NEXT.test(text)) toks.ignoredLines.add(line + 1);
        else if (IGNORE_LINE.test(text)) toks.ignoredLines.add(startLine);
        i = Math.min(n, j + 2); continue;
      }
    }

    // preprocessor directive: skip the whole logical line
    if (c === 35 /* # */ && atLineStart) {
      let j = i + 1;
      while (j < n) {
        const ch = src.charCodeAt(j);
        if (ch === 10) break;
        if (ch === 92 && src.charCodeAt(j + 1) === 10) { j += 2; line++; continue; }
        if (ch === 92 && src.charCodeAt(j + 1) === 13 && src.charCodeAt(j + 2) === 10) { j += 3; line++; continue; }
        if (ch === 47 && src.charCodeAt(j + 1) === 47) { // trailing // comment
          const e = src.indexOf('\n', j); const end = e < 0 ? n : e;
          markComment(src.slice(j, end)); j = end; break;
        }
        if (ch === 47 && src.charCodeAt(j + 1) === 42) {
          const e = src.indexOf('*/', j + 2); const end = e < 0 ? n : e + 2;
          for (let k = j; k < end; k++) if (src.charCodeAt(k) === 10) line++;
          j = end; continue;
        }
        j++;
      }
      i = j; continue;
    }
    atLineStart = false;

    // identifiers (and literal prefixes)
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src.charCodeAt(j))) j++;
      const next = src.charCodeAt(j);
      if (next === 34 /* " */ || next === 39 /* ' */) {
        const prefix = src.slice(i, j);
        if (next === 34 && (prefix === 'R' || prefix === 'LR' || prefix === 'uR' || prefix === 'UR' || prefix === 'u8R')) {
          const r = rawString(src, j);
          for (let k = j; k < r; k++) if (src.charCodeAt(k) === 10) line++;
          toks.push(Tok.String, i, r, line); i = r; continue;
        }
        if (prefix === 'L' || prefix === 'u' || prefix === 'U' || prefix === 'u8') {
          const r = quoted(src, j, next);
          toks.push(next === 34 ? Tok.String : Tok.Char, i, r, line); i = r; continue;
        }
      }
      toks.push(Tok.Ident, i, j, line); i = j; continue;
    }

    // numbers (with digit separators, exponents, suffixes)
    if (isDigit(c) || (c === 46 && isDigit(src.charCodeAt(i + 1)))) {
      let j = i + 1;
      while (j < n) {
        const ch = src.charCodeAt(j);
        if (isIdPart(ch) || ch === 46) { j++; continue; }
        if (ch === 39 && isIdPart(src.charCodeAt(j + 1))) { j += 2; continue; } // 1'000
        if ((ch === 43 || ch === 45) && /[eEpP]/.test(src[j - 1])) { j++; continue; }
        break;
      }
      toks.push(Tok.Number, i, j, line); i = j; continue;
    }

    // string / char literals
    if (c === 34 || c === 39) {
      const r = quoted(src, i, c);
      toks.push(c === 34 ? Tok.String : Tok.Char, i, r, line); i = r; continue;
    }

    // punctuation
    let len = 1;
    if (PUNCT3.some(p => src.startsWith(p, i))) len = 3;
    else if (PUNCT2.some(p => src.startsWith(p, i))) len = 2;
    toks.push(Tok.Punct, i, i + len, line);
    i += len;
  }
  return toks;
}

/** End offset (exclusive) of a quoted literal starting at `i`. Stops at an unescaped newline. */
function quoted(src: string, i: number, q: number): number {
  let j = i + 1;
  const n = src.length;
  while (j < n) {
    const ch = src.charCodeAt(j);
    if (ch === 92) { j += 2; continue; }
    if (ch === q) return j + 1;
    if (ch === 10) return j; // unterminated: recover at end of line
    j++;
  }
  return n;
}

/** End offset of a raw string whose opening quote is at `q`: R"delim( ... )delim". */
function rawString(src: string, q: number): number {
  const open = src.indexOf('(', q + 1);
  if (open < 0 || open - q - 1 > 16) return quoted(src, q, 34);
  const delim = src.slice(q + 1, open);
  const close = src.indexOf(')' + delim + '"', open + 1);
  return close < 0 ? src.length : close + delim.length + 2;
}
