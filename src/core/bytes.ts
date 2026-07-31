/** Byte-level primitives. Everything here is allocation-free by construction: character class
 * tests are 256-entry lookup tables (no regex, no switch), and numbers are parsed straight out of
 * the Uint8Array rather than via parseFloat(str.slice(a, b)) — which allocates a string per number,
 * and a PDF is drenched in numbers (every rect, matrix, and content-stream operand). */

/** Byte constants. A plain frozen object rather than `const enum` so the module stays erasable
 * under per-file transpilers (bun, node --experimental-strip-types) — V8 inlines these anyway. */
export const C = {
  NUL: 0x00,
  TAB: 0x09,
  LF: 0x0a,
  FF: 0x0c,
  CR: 0x0d,
  SP: 0x20,
  PCT: 0x25, // %
  LPAREN: 0x28,
  RPAREN: 0x29,
  LT: 0x3c, // <
  GT: 0x3e, // >
  LBRACKET: 0x5b,
  RBRACKET: 0x5d,
  LBRACE: 0x7b,
  RBRACE: 0x7d,
  SLASH: 0x2f,
  PLUS: 0x2b,
  MINUS: 0x2d,
  DOT: 0x2e,
  ZERO: 0x30,
  NINE: 0x39,
  HASH: 0x23,
  BACKSLASH: 0x5c,
  GREATER: 0x3e,
} as const;

/** PDF 32000-1 Table 1: the six whitespace bytes. */
export const IS_WS = /* @__PURE__ */ buildWs();
/** PDF 32000-1 Table 2: the eight delimiters plus '%'. */
export const IS_DELIM = /* @__PURE__ */ buildDelim();
/** Regular = neither whitespace nor delimiter. Token bodies scan on this. */
export const IS_REGULAR = /* @__PURE__ */ buildRegular();
export const IS_DIGIT = /* @__PURE__ */ buildDigit();
/** Hex digit value, or -1. Used by <AB12> strings and #xx name escapes. */
export const HEX_VAL = /* @__PURE__ */ buildHex();

function buildWs(): Uint8Array {
  const t = new Uint8Array(256);
  for (const b of [C.NUL, C.TAB, C.LF, C.FF, C.CR, C.SP]) t[b] = 1;
  return t;
}

function buildDelim(): Uint8Array {
  const t = new Uint8Array(256);
  for (const b of [
    C.LPAREN,
    C.RPAREN,
    C.LT,
    C.GT,
    C.LBRACKET,
    C.RBRACKET,
    C.LBRACE,
    C.RBRACE,
    C.SLASH,
    C.PCT,
  ])
    t[b] = 1;
  return t;
}

function buildRegular(): Uint8Array {
  const t = new Uint8Array(256);
  for (let b = 0; b < 256; b++) t[b] = IS_WS[b] || IS_DELIM[b] ? 0 : 1;
  return t;
}

function buildDigit(): Uint8Array {
  const t = new Uint8Array(256);
  for (let b = C.ZERO; b <= C.NINE; b++) t[b] = 1;
  return t;
}

function buildHex(): Int8Array {
  const t = new Int8Array(256).fill(-1);
  for (let i = 0; i < 10; i++) t[0x30 + i] = i;
  for (let i = 0; i < 6; i++) {
    t[0x41 + i] = 10 + i;
    t[0x61 + i] = 10 + i;
  }
  return t;
}

/** FNV-1a over a byte range. Used to intern names without materialising a JS string first. */
export function hashBytes(buf: Uint8Array, start: number, end: number): number {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    h ^= buf[i]!;
    // h *= 16777619, kept in 32-bit range without Math.imul overflow surprises
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

export function bytesEqual(
  a: Uint8Array,
  aStart: number,
  aEnd: number,
  b: Uint8Array,
  bStart: number,
  bEnd: number,
): boolean {
  if (aEnd - aStart !== bEnd - bStart) return false;
  for (let i = aStart, j = bStart; i < aEnd; i++, j++) if (a[i] !== b[j]) return false;
  return true;
}

/** Does `buf` contain `pat` (ASCII) at `pos`? */
export function matchAt(buf: Uint8Array, pos: number, pat: Uint8Array): boolean {
  if (pos + pat.length > buf.length) return false;
  for (let i = 0; i < pat.length; i++) if (buf[pos + i] !== pat[i]) return false;
  return true;
}

export function ascii(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** Last index of `pat` at or before `from`. Used to find `startxref` in the tail. */
export function lastIndexOfBytes(buf: Uint8Array, pat: Uint8Array, from: number): number {
  if (pat.length === 0) return -1;
  const first = pat[0]!;
  let i = Math.min(from, buf.length - pat.length);
  while (i >= 0) {
    i = buf.lastIndexOf(first, i);
    if (i < 0) return -1;
    if (matchAt(buf, i, pat)) return i;
    i--;
  }
  return -1;
}

/** Substring search over bytes.
 *
 * The skip is delegated to `TypedArray.prototype.indexOf`, which is a native memchr rather than a
 * per-position JS loop; only positions whose first byte already matches are verified. That is the
 * difference between one comparison per byte in the interpreter and one native scan. */
export function indexOfBytes(buf: Uint8Array, pat: Uint8Array, from: number): number {
  const limit = buf.length - pat.length;
  if (limit < 0 || pat.length === 0) return -1;
  const first = pat[0]!;
  let i = Math.max(0, from);
  while (i <= limit) {
    i = buf.indexOf(first, i);
    if (i < 0 || i > limit) return -1;
    if (matchAt(buf, i, pat)) return i;
    i++;
  }
  return -1;
}

/** Signed integer from bytes [start,end). Returns NaN if the range holds no digits. */
export function parseIntBytes(buf: Uint8Array, start: number, end: number): number {
  let i = start;
  let sign = 1;
  if (i < end && (buf[i] === C.PLUS || buf[i] === C.MINUS)) {
    if (buf[i] === C.MINUS) sign = -1;
    i++;
  }
  if (i >= end) return NaN;
  let n = 0;
  let any = false;
  for (; i < end; i++) {
    const d = buf[i]! - C.ZERO;
    if (d < 0 || d > 9) break;
    n = n * 10 + d;
    any = true;
  }
  return any ? sign * n : NaN;
}

/** Real from bytes [start,end). Handles PDF's tolerated oddities: leading '.', trailing '.',
 * and multiple signs. No allocation — this is the single hottest numeric path in a parser. */
export function parseRealBytes(buf: Uint8Array, start: number, end: number): number {
  let i = start;
  let sign = 1;
  while (i < end && (buf[i] === C.PLUS || buf[i] === C.MINUS)) {
    if (buf[i] === C.MINUS) sign = -sign;
    i++;
  }
  let n = 0;
  let any = false;
  for (; i < end; i++) {
    const d = buf[i]! - C.ZERO;
    if (d < 0 || d > 9) break;
    n = n * 10 + d;
    any = true;
  }
  if (i < end && buf[i] === C.DOT) {
    i++;
    let scale = 0.1;
    for (; i < end; i++) {
      const d = buf[i]! - C.ZERO;
      if (d < 0 || d > 9) break;
      n += d * scale;
      scale *= 0.1;
      any = true;
    }
  }
  return any ? sign * n : NaN;
}
