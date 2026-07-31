/** Recursive-descent object parser over the allocation-free lexer.
 *
 * The only lookahead the PDF grammar needs is two tokens, to tell `12 0 R` from `12 0` followed by
 * something else. We do that by snapshotting the lexer position (an integer) rather than by
 * buffering token objects. */
import { Lexer, T, KW } from "./lexer.ts";
import { indexOfBytes, ascii, IS_WS, C } from "./bytes.ts";
import { N } from "./names.ts";
import {
  PdfDict,
  PdfStream,
  PdfString,
  refOf,
  isNum,
  type PdfValue,
  type StringOwner,
} from "./objects.ts";

const ENDSTREAM = /* @__PURE__ */ ascii("endstream");
const ENDOBJ = /* @__PURE__ */ ascii("endobj");

/** Offsets of every `endstream` in a buffer, ascending.
 *
 * A wrong /Length forces a forward scan for `endstream`. Doing that per stream is O(n) each, so a
 * file with many bad lengths is O(n²) — a cheap denial-of-service. Indexing the buffer once turns
 * every subsequent lookup into a binary search. The cache is keyed on the buffer itself, so object
 * streams (which have their own decoded buffer) get their own index. */
const endstreamCache = new WeakMap<Uint8Array, Uint32Array>();
const endobjCache = new WeakMap<Uint8Array, Uint32Array>();

function buildIndex(buf: Uint8Array, pat: Uint8Array): Uint32Array {
  const found: number[] = [];
  for (let p = 0; ;) {
    const at = indexOfBytes(buf, pat, p);
    if (at < 0) break;
    found.push(at);
    p = at + 1;
  }
  return Uint32Array.from(found);
}

function endstreamIndex(buf: Uint8Array): Uint32Array {
  let hit = endstreamCache.get(buf);
  if (!hit) {
    hit = buildIndex(buf, ENDSTREAM);
    endstreamCache.set(buf, hit);
  }
  return hit;
}

function endobjIndex(buf: Uint8Array): Uint32Array {
  let hit = endobjCache.get(buf);
  if (!hit) {
    hit = buildIndex(buf, ENDOBJ);
    endobjCache.set(buf, hit);
  }
  return hit;
}

function firstAtOrAfter(idx: Uint32Array, pos: number): number {
  let lo = 0,
    hi = idx.length - 1,
    ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (idx[mid]! >= pos) {
      ans = idx[mid]!;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return ans;
}

/** First `endstream` at or after `pos`, or -1. */
function endstreamAtOrAfter(buf: Uint8Array, pos: number): number {
  return firstAtOrAfter(endstreamIndex(buf), pos);
}

/** First `endobj` at or after `pos`, or -1. */
function endobjAtOrAfter(buf: Uint8Array, pos: number): number {
  return firstAtOrAfter(endobjIndex(buf), pos);
}

export interface ParseCtx {
  /** Resolve a /Length that is itself an indirect reference. Returns null if unresolvable, in
   * which case the parser falls back to scanning for `endstream`. */
  resolveLength?: (v: PdfValue) => number | null;
}

export class Parser {
  readonly lex: Lexer;
  /** When set, every string parsed is tagged for lazy decryption. Objects lifted out of an object
   * stream leave this null — the container was already decrypted, and decrypting twice is the
   * classic way to produce mojibake field names. */
  cryptOwner: StringOwner | null = null;

  constructor(
    buf: Uint8Array,
    pos = 0,
    private readonly ctx: ParseCtx = {},
  ) {
    this.lex = new Lexer(buf, pos);
  }

  get pos(): number {
    return this.lex.pos;
  }
  set pos(p: number) {
    this.lex.pos = p;
  }
  get buf(): Uint8Array {
    return this.lex.buf;
  }

  /** Parse one object at the current position. `depth` guards against pathological nesting in
   * hostile files (SafeDocs corpus has plenty). */
  parseValue(depth = 0): PdfValue {
    const lex = this.lex;
    const kind = lex.next();
    return this.parseFrom(kind, depth);
  }

  private parseFrom(kind: number, depth: number): PdfValue {
    const lex = this.lex;
    if (depth > 200) return null;

    switch (kind) {
      case T.EOF:
        return null;
      case T.Real:
        return lex.num;
      case T.Int:
        return this.maybeRef(lex.num);
      case T.Name:
        return lex.name!;
      case T.Str: {
        const s = new PdfString(lex.buf, lex.start, lex.end, lex.hex);
        if (this.cryptOwner) s.owner = this.cryptOwner;
        return s;
      }
      case T.ArrOpen:
        return this.parseArray(depth);
      case T.DictOpen:
        return this.parseDictOrStream(depth);
      case T.Keyword:
        if (lex.kw === KW.true) return true;
        if (lex.kw === KW.false) return false;
        return null; // null, and anything unrecognised
      default:
        return null;
    }
  }

  /** We have consumed an integer. If the next two tokens are `int R`, this is a reference. */
  private maybeRef(first: number): PdfValue {
    const lex = this.lex;
    const mark = lex.save();
    if (lex.next() === T.Int) {
      const gen = lex.num;
      if (lex.next() === T.Keyword && lex.kw === KW.R) return refOf(first, gen);
    }
    lex.restore(mark);
    return first;
  }

  private parseArray(depth: number): PdfValue[] {
    const lex = this.lex;
    const out: PdfValue[] = [];
    for (;;) {
      const k = lex.next();
      if (k === T.ArrClose || k === T.EOF) break;
      // A stray `>>` inside an array means the array was never closed — bail rather than run on.
      if (k === T.DictClose) break;
      out.push(this.parseFrom(k, depth + 1));
    }
    return out;
  }

  private parseDictOrStream(depth: number): PdfValue {
    const lex = this.lex;
    const dict = new PdfDict();
    for (;;) {
      const k = lex.next();
      if (k === T.DictClose || k === T.EOF) break;
      if (k !== T.Name) {
        // Malformed key. Skip the value too so we resynchronise on the next key.
        if (k === T.ArrClose) continue;
        this.parseFrom(k, depth + 1);
        continue;
      }
      const key = lex.name!;
      dict.set(key, this.parseValue(depth + 1));
    }

    // stream?
    const mark = lex.save();
    if (lex.next() === T.Keyword && lex.kw === KW.stream) {
      return this.finishStream(dict);
    }
    lex.restore(mark);
    return dict;
  }

  /** Positioned just after the `stream` keyword. Per spec the body starts after CRLF or LF. */
  private finishStream(dict: PdfDict): PdfStream {
    const buf = this.lex.buf;
    let p = this.lex.pos;
    if (buf[p] === C.CR) p++;
    if (buf[p] === C.LF) p++;

    const stream = new PdfStream();
    for (const [k, v] of dict.entries()) stream.set(k, v);
    stream.rawStart = p;

    const lenRaw = dict.get(N.Length);
    let len: number | null = null;
    if (isNum(lenRaw)) len = lenRaw;
    else if (lenRaw !== undefined && this.ctx.resolveLength) len = this.ctx.resolveLength(lenRaw);

    let end = -1;
    if (len !== null && len >= 0 && p + len <= buf.length) {
      // Trust /Length only if `endstream` really follows it. Wrong lengths are endemic.
      const q = p + len;
      let scan = q;
      while (scan < buf.length && IS_WS[buf[scan]!]) scan++;
      if (endstreamAtOrAfter(buf, scan) === scan) end = q;
    }
    if (end < 0) {
      // Search for `endstream`, then `endobj`. pdfium's FindStreamEndPos accepts either, and the
      // fallback matters: a stream missing its `endstream` keyword would otherwise swallow the
      // entire remainder of the file, taking every subsequent object with it.
      let found = endstreamAtOrAfter(buf, p);
      if (found < 0) found = endobjAtOrAfter(buf, p);
      if (found < 0) end = buf.length;
      else {
        end = found;
        // back off the EOL that precedes the keyword
        if (end > p && buf[end - 1] === C.LF) end--;
        if (end > p && buf[end - 1] === C.CR) end--;
      }
    }
    stream.rawEnd = end;

    // leave the cursor after `endstream`
    const after = endstreamAtOrAfter(buf, end);
    this.lex.pos = after < 0 ? end : after + ENDSTREAM.length;
    return stream;
  }

  /** Parse `N G obj … endobj` at the current position. Returns null if no header is there. */
  parseIndirect(): { num: number; gen: number; value: PdfValue } | null {
    const lex = this.lex;
    if (lex.next() !== T.Int) return null;
    const num = lex.num;
    if (lex.next() !== T.Int) return null;
    const gen = lex.num;
    if (lex.next() !== T.Keyword || lex.kw !== KW.obj) return null;
    const value = this.parseValue();
    return { num, gen, value };
  }
}

export { ENDOBJ };
