/** Font loading: code → Unicode, and code → width.
 *
 * Text extraction needs exactly two things from a font, and neither requires touching the glyph
 * outlines: what character a byte means, and how far the pen moves afterwards. Both come out of
 * the font dictionary.
 *
 * Unicode, in priority order:
 *   1. /ToUnicode CMap — authoritative when present, and most producers emit it
 *   2. /Differences glyph names, then /Encoding base (Standard/WinAnsi/MacRoman)
 *   3. the embedded font program — cmap/post for TrueType, encoding/charset for CFF, the
 *      cleartext /Encoding for Type1 — consulted *before* the base tables for symbolic fonts
 *      with no /Encoding, where the base tables are only a guess (see font-file.ts / cff.ts)
 *   4. the raw byte
 *
 * Widths: /Widths for simple fonts, /W for Type0 descendants, /MissingWidth or the base-14 tables
 * as fallback. This is what "embedded-font widths" means — no more assuming Helvetica. */
import { N, nameOf } from "../core/names.ts";
import {
  isDict,
  isName,
  isNum,
  isStream,
  isArray,
  type PdfDict,
  type PdfValue,
} from "../core/objects.ts";
import { Lexer, T } from "../core/lexer.ts";
import { standard14, stdCharWidth, type StdMetrics } from "./metrics.ts";
import { WIN_ANSI, MAC_ROMAN, STANDARD, glyphToUnicode } from "./glyphs.ts";
import { parseSfnt, parseType1 } from "./font-file.ts";
import { parseCff } from "./cff.ts";
import type { PdfDocument } from "../doc/doc.ts";

const nToUnicode = /* @__PURE__ */ nameOf("ToUnicode");
const nWidths = /* @__PURE__ */ nameOf("Widths");
const nFirstChar = /* @__PURE__ */ nameOf("FirstChar");
const nFontDescriptor = /* @__PURE__ */ nameOf("FontDescriptor");
const nMissingWidth = /* @__PURE__ */ nameOf("MissingWidth");
const nAscent = /* @__PURE__ */ nameOf("Ascent");
const nDescent = /* @__PURE__ */ nameOf("Descent");
const nFontBBox = /* @__PURE__ */ nameOf("FontBBox");
const nCapHeight = /* @__PURE__ */ nameOf("CapHeight");
const nXHeight = /* @__PURE__ */ nameOf("XHeight");
const nBaseFont = /* @__PURE__ */ nameOf("BaseFont");
const nDifferences = /* @__PURE__ */ nameOf("Differences");
const nBaseEncoding = /* @__PURE__ */ nameOf("BaseEncoding");
const nWinAnsiEncoding = /* @__PURE__ */ nameOf("WinAnsiEncoding");
const nMacRomanEncoding = /* @__PURE__ */ nameOf("MacRomanEncoding");
const nType0 = /* @__PURE__ */ nameOf("Type0");
const nType3 = /* @__PURE__ */ nameOf("Type3");
const nDescendantFonts = /* @__PURE__ */ nameOf("DescendantFonts");
const nW = /* @__PURE__ */ nameOf("W");
const nDW = /* @__PURE__ */ nameOf("DW");
const nIdentityH = /* @__PURE__ */ nameOf("Identity-H");
const nIdentityV = /* @__PURE__ */ nameOf("Identity-V");
const nFontMatrix = /* @__PURE__ */ nameOf("FontMatrix");
const nEncodingName = /* @__PURE__ */ nameOf("Encoding");
const nFlags = /* @__PURE__ */ nameOf("Flags");
const nFontFile = /* @__PURE__ */ nameOf("FontFile");
const nFontFile2 = /* @__PURE__ */ nameOf("FontFile2");
const nFontFile3 = /* @__PURE__ */ nameOf("FontFile3");
const nCIDToGIDMap = /* @__PURE__ */ nameOf("CIDToGIDMap");

/** One decoded glyph: what the byte(s) meant and how far to advance. */
export interface Glyph {
  code: number; // raw character code
  unicode: number; // -1 when unmappable
  width: number; // glyph space /1000, i.e. already divided
  nBytes: number;
  isSpace: boolean; // single-byte code 32 — the only case /Tw applies to
}

// ---- CMaps -----------------------------------------------------------------------------------

interface CodespaceRange {
  low: number;
  high: number;
  nBytes: number;
}

/** A CMap, used both for /Encoding (code → CID) and /ToUnicode (code → Unicode). */
class CMap {
  codespace: CodespaceRange[] = [];
  single = new Map<number, number>();
  ranges: Array<{ lo: number; hi: number; dst: number }> = [];
  /** Identity CMaps skip all lookup. */
  identity = false;
  defaultBytes = 1;

  private sorted = false;

  /** Ranges are scanned once per glyph, so a linear walk makes extraction O(glyphs × ranges).
   * A ToUnicode CMap for a large subset font routinely has hundreds of bfranges. */
  lookup(code: number): number {
    if (this.identity) return code;
    const s = this.single.get(code);
    if (s !== undefined) return s;
    const r = this.ranges;
    if (r.length === 0) return -1;
    if (!this.sorted) {
      r.sort((a, b) => a.lo - b.lo);
      this.sorted = true;
    }
    let lo = 0,
      hi = r.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = r[mid]!;
      if (code < e.lo) hi = mid - 1;
      else if (code > e.hi) lo = mid + 1;
      else return e.dst + (code - e.lo);
    }
    return -1;
  }

  /** How many bytes the next code occupies, per the codespace ranges. */
  bytesAt(buf: Uint8Array, pos: number): number {
    if (this.codespace.length === 0) return this.defaultBytes;
    for (let n = 1; n <= 4 && pos + n <= buf.length; n++) {
      let v = 0;
      for (let i = 0; i < n; i++) v = (v << 8) | buf[pos + i]!;
      for (const r of this.codespace) if (r.nBytes === n && v >= r.low && v <= r.high) return n;
    }
    return this.defaultBytes;
  }
}

function hexVal(buf: Uint8Array, start: number, end: number): { v: number; nBytes: number } {
  let v = 0,
    digits = 0;
  for (let i = start; i < end; i++) {
    const c = buf[i]!;
    const d =
      c >= 0x30 && c <= 0x39
        ? c - 0x30
        : c >= 0x41 && c <= 0x46
          ? c - 55
          : c >= 0x61 && c <= 0x66
            ? c - 87
            : -1;
    if (d < 0) continue;
    v = v * 16 + d;
    digits++;
  }
  return { v, nBytes: Math.max(1, Math.ceil(digits / 2)) };
}

/** First UTF-16BE code point of a hex destination string. pdfium reports one character per index,
 * so a ligature mapping to "ffi" contributes its first unit. */
function hexToUnicode(buf: Uint8Array, start: number, end: number): number {
  const bytes: number[] = [];
  let hi = -1;
  for (let i = start; i < end; i++) {
    const c = buf[i]!;
    const d =
      c >= 0x30 && c <= 0x39
        ? c - 0x30
        : c >= 0x41 && c <= 0x46
          ? c - 55
          : c >= 0x61 && c <= 0x66
            ? c - 87
            : -1;
    if (d < 0) continue;
    if (hi < 0) hi = d;
    else {
      bytes.push((hi << 4) | d);
      hi = -1;
    }
  }
  if (bytes.length >= 2) return (bytes[0]! << 8) | bytes[1]!;
  if (bytes.length === 1) return bytes[0]!;
  return -1;
}

/** Parse a CMap program. Handles the operators that matter for /ToUnicode and CID encodings. */
function parseCMap(data: Uint8Array, unicodeMode: boolean): CMap {
  const cm = new CMap();
  const lex = new Lexer(data, 0);

  // Pending operands, kept as raw token descriptors so hex strings keep their byte count.
  type Tok = { kind: number; num: number; start: number; end: number };
  const stack: Tok[] = [];

  for (;;) {
    const k = lex.next();
    if (k === T.EOF) break;

    if (k === T.Keyword) {
      const kw = data.subarray(lex.start, lex.end);
      const name = String.fromCharCode(...kw);

      if (name === "endcodespacerange") {
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const a = stack[i]!,
            b = stack[i + 1]!;
          if (a.kind !== T.Str || b.kind !== T.Str) continue;
          const lo = hexVal(data, a.start, a.end);
          const hi = hexVal(data, b.start, b.end);
          cm.codespace.push({ low: lo.v, high: hi.v, nBytes: lo.nBytes });
        }
        if (cm.codespace.length) cm.defaultBytes = cm.codespace[0]!.nBytes;
      } else if (name === "endbfchar" || name === "endcidchar") {
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const a = stack[i]!,
            b = stack[i + 1]!;
          if (a.kind !== T.Str) continue;
          const src = hexVal(data, a.start, a.end).v;
          const dst =
            unicodeMode && b.kind === T.Str
              ? hexToUnicode(data, b.start, b.end)
              : b.kind === T.Int
                ? b.num
                : hexVal(data, b.start, b.end).v;
          if (dst >= 0) cm.single.set(src, dst);
        }
      } else if (name === "endbfrange" || name === "endcidrange") {
        for (let i = 0; i + 2 < stack.length; i += 3) {
          const a = stack[i]!,
            b = stack[i + 1]!,
            c = stack[i + 2]!;
          if (a.kind !== T.Str || b.kind !== T.Str) continue;
          const lo = hexVal(data, a.start, a.end).v;
          const hi = hexVal(data, b.start, b.end).v;
          if (c.kind === T.Int) cm.ranges.push({ lo, hi, dst: c.num });
          else if (c.kind === T.Str) {
            const dst = unicodeMode
              ? hexToUnicode(data, c.start, c.end)
              : hexVal(data, c.start, c.end).v;
            if (dst >= 0) cm.ranges.push({ lo, hi, dst });
          }
          // The [ <a> <b> … ] form is handled below via the array branch.
        }
      }
      stack.length = 0;
      continue;
    }

    if (k === T.ArrOpen) {
      // bfrange with an explicit destination array: <lo> <hi> [ <d0> <d1> ... ]
      const lo =
        stack.length >= 2 && stack[stack.length - 2]!.kind === T.Str
          ? hexVal(data, stack[stack.length - 2]!.start, stack[stack.length - 2]!.end).v
          : -1;
      let idx = 0;
      for (;;) {
        const kk = lex.next();
        if (kk === T.ArrClose || kk === T.EOF) break;
        if (kk === T.Str && lo >= 0) {
          const u = unicodeMode
            ? hexToUnicode(data, lex.start, lex.end)
            : hexVal(data, lex.start, lex.end).v;
          if (u >= 0) cm.single.set(lo + idx, u);
        }
        idx++;
      }
      stack.length = 0;
      continue;
    }

    if (stack.length > 3000) stack.length = 0; // runaway guard
    stack.push({ kind: k, num: lex.num, start: lex.start, end: lex.end });
  }
  return cm;
}

// ---- fonts -----------------------------------------------------------------------------------

/** The embedded font program out of a FontDescriptor, with its container sniffed: /FontFile3 is
 * usually bare CFF but can be a full OpenType file, and telling them apart needs the bytes. */
function embeddedProgram(
  doc: PdfDocument,
  fd: PdfDict,
): { data: Uint8Array; kind: "sfnt" | "cff" | "type1" } | null {
  const ff2 = doc.resolve(fd.get(nFontFile2));
  if (isStream(ff2)) return { data: doc.streamData(ff2), kind: "sfnt" };
  const ff3 = doc.resolve(fd.get(nFontFile3));
  if (isStream(ff3)) {
    const data = doc.streamData(ff3);
    const sfnt =
      data.length >= 4 &&
      ((data[0] === 0x4f && data[1] === 0x54 && data[2] === 0x54 && data[3] === 0x4f) || // OTTO
        (data[0] === 0x00 && data[1] === 0x01 && data[2] === 0x00 && data[3] === 0x00));
    return { data, kind: sfnt ? "sfnt" : "cff" };
  }
  const ff = doc.resolve(fd.get(nFontFile));
  if (isStream(ff)) return { data: doc.streamData(ff), kind: "type1" };
  return null;
}

export class Font {
  /** True for Type0 — multi-byte codes driven by the encoding CMap. */
  composite = false;
  private encodingCMap: CMap | null = null; // code → CID
  private toUnicode: CMap | null = null;
  private encodingUni: Uint16Array | null = null; // simple fonts: code → Unicode
  private diffUni = new Map<number, number>(); // /Differences overrides

  // From the embedded font program, parsed on the first code the dictionary cannot answer.
  private embedUni: Map<number, number> | null = null; // simple fonts: code → Unicode
  private embedFirst = false; // consult before the base encoding table (symbolic, no /Encoding)
  private gidUni: Map<number, number> | null = null; // composite fonts: glyph id → Unicode
  private cidToGid: Uint16Array | null = null; // /CIDToGIDMap stream; null means identity
  private embedLoad: (() => void) | null = null;

  private ensureEmbedded(): void {
    const load = this.embedLoad;
    if (!load) return;
    this.embedLoad = null; // run once; a throw below still counts as run
    try {
      load();
    } catch {
      /* a malformed font program falls back to the dictionary tables */
    }
  }

  private firstChar = 0;
  private widths: number[] | null = null;
  private missingWidth = -1;
  private cidWidths: Map<number, number> | null = null;
  private defaultWidth = 1000;
  private std: StdMetrics = standard14("Helvetica");

  ascent = 0.718;
  descent = -0.207;
  capHeight = 0.7;
  xHeight = 0.52;
  /** Type3 fonts carry their own glyph space scale. */
  fontMatrixScale = 0.001;

  /** Decode one glyph starting at `pos`. */
  glyphAt(buf: Uint8Array, pos: number): Glyph {
    if (this.composite) {
      const n = this.encodingCMap ? this.encodingCMap.bytesAt(buf, pos) : 2;
      let code = 0;
      for (let i = 0; i < n && pos + i < buf.length; i++) code = (code << 8) | buf[pos + i]!;
      const cid = this.encodingCMap ? this.encodingCMap.lookup(code) : code;
      return {
        code,
        unicode: this.unicodeFor(code, cid),
        width: this.cidWidth(cid < 0 ? code : cid) / 1000,
        nBytes: n,
        isSpace: false, // /Tw applies to single-byte code 32 only
      };
    }
    const code = buf[pos]!;
    return {
      code,
      unicode: this.unicodeFor(code, code),
      width: this.simpleWidth(code) / 1000,
      nBytes: 1,
      isSpace: code === 32,
    };
  }

  private unicodeFor(code: number, cid: number): number {
    if (this.toUnicode) {
      const u = this.toUnicode.lookup(code);
      if (u >= 0 && u !== 0) return u;
    }
    const d = this.diffUni.get(code);
    if (d !== undefined) return d;
    if (this.composite) {
      // No /ToUnicode. When the descendant embeds a TrueType font, CID → GID → the font's own
      // unicode cmap read in reverse recovers what the producer dropped.
      this.ensureEmbedded();
      if (this.gidUni && cid >= 0) {
        const gid = this.cidToGid ? (cid < this.cidToGid.length ? this.cidToGid[cid]! : 0) : cid;
        const u = this.gidUni.get(gid);
        if (u !== undefined) return u;
      }
      return -1;
    }
    if (this.embedFirst) {
      // Symbolic font with no /Encoding: the base tables are guesses, the font's cmap is not.
      this.ensureEmbedded();
      const u = this.embedUni?.get(code);
      if (u !== undefined) return u;
    }
    if (this.encodingUni) {
      const u = this.encodingUni[code]!;
      if (u) return u;
    }
    if (!this.embedFirst) {
      this.ensureEmbedded();
      const u = this.embedUni?.get(code);
      if (u !== undefined) return u;
    }
    return code >= 32 ? code : -1;
  }

  private simpleWidth(code: number): number {
    if (this.widths) {
      const i = code - this.firstChar;
      if (i >= 0 && i < this.widths.length) {
        const w = this.widths[i]!;
        // A zero entry is legitimate for a blank glyph, but many producers pad with zeros for
        // codes they never use. Trust it; only an absent entry falls through.
        if (Number.isFinite(w)) return w;
      }
    }
    if (this.missingWidth >= 0) return this.missingWidth;
    return stdCharWidth(this.std, code);
  }

  private cidWidth(cid: number): number {
    if (this.cidWidths) {
      const w = this.cidWidths.get(cid);
      if (w !== undefined) return w;
    }
    return this.defaultWidth;
  }

  static load(doc: PdfDocument, dict: PdfDict): Font {
    const f = new Font();
    const subtype = doc.resolve(dict.get(N.Subtype));
    const rawBase = dict.get(nBaseFont);
    const baseFont = doc.name(rawBase) ?? doc.str(rawBase);
    const baseName = baseFont ? baseFont.text : "Helvetica";
    f.std = standard14(baseName);
    f.ascent = f.std.ascent;
    f.descent = f.std.descent;

    // /ToUnicode is independent of font kind.
    const tu = doc.resolve(dict.get(nToUnicode));
    if (isStream(tu)) {
      try {
        f.toUnicode = parseCMap(doc.streamData(tu), true);
      } catch {
        /* ignore */
      }
    }

    if (subtype === nType0) {
      f.loadType0(doc, dict);
      return f;
    }
    f.loadSimple(doc, dict, subtype === nType3);
    return f;
  }

  private loadSimple(doc: PdfDocument, dict: PdfDict, type3: boolean): void {
    const fc = doc.resolve(dict.get(nFirstChar));
    if (isNum(fc)) this.firstChar = fc;
    const w = doc.array(dict.get(nWidths));
    if (w && w.length) this.widths = w.map((v) => doc.numberOf(v, NaN));

    const fd = doc.dict(dict.get(nFontDescriptor));
    if (fd) {
      const mw = doc.resolve(fd.get(nMissingWidth));
      if (isNum(mw)) this.missingWidth = mw;
      const ch = doc.resolve(fd.get(nCapHeight));
      const xh = doc.resolve(fd.get(nXHeight));
      if (isNum(ch) && ch > 0) this.capHeight = ch / 1000;
      if (isNum(xh) && xh > 0) this.xHeight = xh / 1000;
      const asc = doc.resolve(fd.get(nAscent));
      const dsc = doc.resolve(fd.get(nDescent));
      if (isNum(asc) && asc !== 0) this.ascent = asc / 1000;
      if (isNum(dsc) && dsc !== 0) this.descent = dsc / 1000;
      if (!isNum(asc) || !isNum(dsc)) {
        const bbox = doc.array(fd.get(nFontBBox));
        if (bbox && bbox.length >= 4) {
          const y0 = doc.numberOf(bbox[1], 0),
            y1 = doc.numberOf(bbox[3], 0);
          if (y1 > 0) this.ascent = y1 / 1000;
          if (y0 < 0) this.descent = y0 / 1000;
        }
      }
    }

    if (type3) {
      const fm = doc.array(dict.get(nFontMatrix));
      if (fm && fm.length >= 4) this.fontMatrixScale = Math.abs(doc.numberOf(fm[0], 0.001));
    }

    // encoding
    const enc = doc.resolve(dict.get(nEncodingName));
    this.encodingUni = STANDARD;
    let base: PdfValue | undefined = enc;
    if (isDict(enc)) base = doc.resolve(enc.get(nBaseEncoding));
    if (base === nWinAnsiEncoding) this.encodingUni = WIN_ANSI;
    else if (base === nMacRomanEncoding) this.encodingUni = MAC_ROMAN;

    if (isDict(enc)) {
      const diffs = doc.array(enc.get(nDifferences));
      if (diffs) {
        let code = 0;
        for (const d of diffs) {
          const r = doc.resolve(d);
          if (isNum(r)) {
            code = r;
            continue;
          }
          if (r && typeof r === "object" && "text" in r) {
            const u = glyphToUnicode(r.text);
            if (u >= 0) this.diffUni.set(code, u);
            code++;
          }
        }
      }
    }

    if (fd) {
      // A named /Encoding (or a /BaseEncoding) is the producer stating the code meanings; the
      // font program is then only a fallback. A symbolic font without one is the reverse: the
      // base tables are a guess and the font's own cmap is authoritative.
      const flags = doc.numberOf(fd.get(nFlags), 0);
      const symbolic = (flags & 4) !== 0 && (flags & 32) === 0;
      const explicitEnc = isName(enc) || (isDict(enc) && base !== undefined && base !== null);
      this.embedFirst = symbolic && !explicitEnc;
      this.embedLoad = () => {
        const prog = embeddedProgram(doc, fd);
        if (!prog) return;
        if (prog.kind === "sfnt") this.embedUni = parseSfnt(prog.data)?.codeUni ?? null;
        else if (prog.kind === "cff") this.embedUni = parseCff(prog.data);
        else this.embedUni = parseType1(prog.data);
      };
    }
  }

  private loadType0(doc: PdfDocument, dict: PdfDict): void {
    this.composite = true;
    const enc = doc.resolve(dict.get(nEncodingName));
    if (enc === nIdentityH || enc === nIdentityV) {
      const cm = new CMap();
      cm.identity = true;
      cm.defaultBytes = 2;
      this.encodingCMap = cm;
    } else if (isStream(enc)) {
      try {
        this.encodingCMap = parseCMap(doc.streamData(enc), false);
      } catch {
        /* ignore */
      }
    } else {
      const cm = new CMap();
      cm.identity = true;
      cm.defaultBytes = 2;
      this.encodingCMap = cm; // predefined CJK CMaps are not carried; assume 2-byte identity
    }

    const desc = doc.array(dict.get(nDescendantFonts));
    const df = desc && desc.length ? doc.dict(desc[0]) : null;
    if (!df) return;

    const dw = doc.resolve(df.get(nDW));
    this.defaultWidth = isNum(dw) ? dw : 1000;

    const wArr = doc.array(df.get(nW));
    if (wArr) {
      this.cidWidths = new Map();
      for (let i = 0; i < wArr.length;) {
        const first = doc.numberOf(wArr[i], NaN);
        const second = doc.resolve(wArr[i + 1]);
        if (isArray(second)) {
          const list = second;
          for (let k = 0; k < list.length; k++) {
            this.cidWidths.set(first + k, doc.numberOf(list[k], this.defaultWidth));
          }
          i += 2;
        } else {
          const last = doc.numberOf(wArr[i + 1], NaN);
          const width = doc.numberOf(wArr[i + 2], this.defaultWidth);
          if (Number.isFinite(first) && Number.isFinite(last) && last - first < 65536) {
            for (let c = first; c <= last; c++) this.cidWidths.set(c, width);
          }
          i += 3;
        }
      }
    }

    const fd = doc.dict(df.get(nFontDescriptor));
    if (fd) {
      const asc = doc.resolve(fd.get(nAscent));
      const dsc = doc.resolve(fd.get(nDescent));
      if (isNum(asc) && asc !== 0) this.ascent = asc / 1000;
      if (isNum(dsc) && dsc !== 0) this.descent = dsc / 1000;

      // Without /ToUnicode, the descendant's embedded TrueType file is the only source of
      // meaning: CID → GID (via /CIDToGIDMap, identity when absent) → reverse unicode cmap.
      const c2g = doc.resolve(df.get(nCIDToGIDMap));
      this.embedLoad = () => {
        const prog = embeddedProgram(doc, fd);
        if (!prog || prog.kind !== "sfnt") return; // bare-CFF descendants are CID-keyed: no names
        this.gidUni = parseSfnt(prog.data)?.gidUni ?? null;
        if (this.gidUni && isStream(c2g)) {
          const raw = doc.streamData(c2g);
          const n = raw.length >> 1;
          const map = new Uint16Array(n);
          for (let i = 0; i < n; i++) map[i] = (raw[i * 2]! << 8) | raw[i * 2 + 1]!;
          this.cidToGid = map;
        }
      };
    }
  }
}

/** Fonts are cached per document — a page's resources name the same font object repeatedly, and
 * parsing a ToUnicode CMap is not free. */
const cache = new WeakMap<PdfDict, Font>();

export function loadFont(doc: PdfDocument, dict: PdfDict): Font {
  const hit = cache.get(dict);
  if (hit) return hit;
  let f: Font;
  try {
    f = Font.load(doc, dict);
  } catch {
    f = new Font();
  }
  cache.set(dict, f);
  return f;
}
