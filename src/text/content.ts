/** Content-stream interpreter, scoped to text extraction.
 *
 * Enough of the graphics model to know where every glyph lands: the CTM stack, the text matrices,
 * and the text state parameters that affect advance. No painting, no colour, no shading — those
 * belong to a renderer, which this prototype does not attempt.
 *
 * The glyph box is built from the font's advance width and its ascent/descent, transformed by the
 * text rendering matrix. That is an approximation of pdfium's box, which comes from the actual
 * glyph outline; test/text-diff.ts measures how far apart they land and, more importantly, whether
 * the difference ever changes a windowText() answer. */
import { N, nameOf } from "../core/names.ts";
import { Lexer, T } from "../core/lexer.ts";
import {
  PdfString,
  isName,
  isStream,
  isArray,
  type PdfDict,
  type PdfStream,
  type PdfValue,
} from "../core/objects.ts";
import { loadFont, type Font } from "./font.ts";
import { indexOfBytes, ascii, IS_WS } from "../core/bytes.ts";
import type { PdfDocument } from "../doc/doc.ts";
import { PermissionDenied } from "../core/errors.ts";

const nXObject = /* @__PURE__ */ nameOf("XObject");
const nFontRes = /* @__PURE__ */ nameOf("Font");
const nFormType = /* @__PURE__ */ nameOf("Form");
const nMatrixKey = /* @__PURE__ */ nameOf("Matrix");
const EI = /* @__PURE__ */ ascii("EI");

export interface TextGlyph {
  code: number;
  unicode: number;
  /** Page space, PDF convention (y up), normalised x0<=x1, y0<=y1. */
  box: [number, number, number, number];
}

/** A 2D affine matrix held as six mutable scalars.
 *
 * The array-returning version allocated on every multiply and every point transform — nine arrays
 * per glyph, which is millions on a large document. It also aliased: `this.tm = this.tlm` shared
 * one array, so any in-place update would have corrupted both. Scalars remove the allocation and
 * make the aliasing impossible to write by accident, since assignment is an explicit copy. */
class Mat {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e = 0;
  f = 0;

  copyFrom(m: Mat): this {
    this.a = m.a;
    this.b = m.b;
    this.c = m.c;
    this.d = m.d;
    this.e = m.e;
    this.f = m.f;
    return this;
  }

  setTo(a: number, b: number, c: number, d: number, e: number, f: number): this {
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.e = e;
    this.f = f;
    return this;
  }

  identity(): this {
    return this.setTo(1, 0, 0, 1, 0, 0);
  }

  /** this := m × this, in PDF's row-vector convention. */
  preMul(a: number, b: number, c: number, d: number, e: number, f: number): this {
    const { a: A, b: B, c: C, d: D, e: E, f: F } = this;
    this.a = a * A + b * C;
    this.b = a * B + b * D;
    this.c = c * A + d * C;
    this.d = c * B + d * D;
    this.e = e * A + f * C + E;
    this.f = e * B + f * D + F;
    return this;
  }

  /** this := translate(tx, ty) × this — the only pre-multiply in the hot loop. */
  preTranslate(tx: number, ty: number): this {
    this.e = tx * this.a + ty * this.c + this.e;
    this.f = tx * this.b + ty * this.d + this.f;
    return this;
  }

  clone(): Mat {
    return new Mat().copyFrom(this);
  }
}

interface TextState {
  font: Font | null;
  size: number;
  charSpacing: number;
  wordSpacing: number;
  hscale: number; // Tz / 100
  leading: number;
  rise: number;
}

function freshTextState(): TextState {
  return { font: null, size: 0, charSpacing: 0, wordSpacing: 0, hscale: 1, leading: 0, rise: 0 };
}

class Interp {
  out: TextGlyph[] = [];
  private ctm = new Mat();
  private stack: Array<{ ctm: Mat; ts: TextState }> = [];
  private ts: TextState = freshTextState();
  private tm = new Mat();
  private tlm = new Mat();
  /** End of the previous glyph, for gap-based space synthesis. */
  private lastX = NaN;
  private lastY = NaN;
  /** Advance width of the previous glyph, in em. pdfium sizes the word-gap threshold from the
   * adjacent glyph widths rather than from the font size, so a gap after a narrow character
   * counts as a space at a smaller absolute distance than one after a wide character. */
  private lastWidth = 0;

  constructor(private readonly doc: PdfDocument) {}

  run(
    data: Uint8Array,
    resources: PdfDict | null,
    ctm: Mat,
    depth: number,
    seen: Set<PdfStream>,
  ): void {
    if (depth > 12 || this.out.length > 400_000) return;
    const saveCtm = this.ctm.clone();
    this.ctm.copyFrom(ctm);

    const lex = new Lexer(data, 0);
    const ops: PdfValue[] = [];

    for (;;) {
      if (this.doc.deadline.expired()) break;
      const k = lex.next();
      if (k === T.EOF) break;

      switch (k) {
        case T.Int:
        case T.Real:
          if (ops.length < 64) ops.push(lex.num);
          continue;
        case T.Str:
          if (ops.length < 64) ops.push(new PdfString(data, lex.start, lex.end, lex.hex));
          continue;
        case T.Name:
          if (ops.length < 64) ops.push(lex.name!);
          continue;
        case T.ArrOpen: {
          const arr: PdfValue[] = [];
          for (;;) {
            const kk = lex.next();
            if (kk === T.ArrClose || kk === T.EOF) break;
            if (kk === T.Int || kk === T.Real) arr.push(lex.num);
            else if (kk === T.Str) arr.push(new PdfString(data, lex.start, lex.end, lex.hex));
          }
          if (ops.length < 64) ops.push(arr);
          continue;
        }
        case T.DictOpen: {
          // BDC/DP property dicts — consume and discard.
          let d = 1;
          while (d > 0) {
            const kk = lex.next();
            if (kk === T.EOF) break;
            if (kk === T.DictOpen) d++;
            else if (kk === T.DictClose) d--;
          }
          continue;
        }
        case T.Keyword:
          this.op(data, lex, ops, resources, depth, seen);
          ops.length = 0;
          continue;
        default:
          continue;
      }
    }
    this.ctm.copyFrom(saveCtm);
  }

  private num(ops: PdfValue[], i: number): number {
    const v = ops[i];
    return typeof v === "number" ? v : 0;
  }

  private op(
    data: Uint8Array,
    lex: Lexer,
    ops: PdfValue[],
    resources: PdfDict | null,
    depth: number,
    seen: Set<PdfStream>,
  ): void {
    // Operator names fold to an integer rather than a JS string. Building a string per operator
    // is exactly the allocation pattern this prototype criticises elsewhere, and a content stream
    // has one operator every few bytes. All PDF operators we act on are 1–2 bytes.
    switch (opCode(data, lex.start, lex.end)) {
      case OP.q:
        this.stack.push({ ctm: this.ctm.clone(), ts: { ...this.ts } });
        if (this.stack.length > 128) this.stack.shift();
        return;
      case OP.Q: {
        const s = this.stack.pop();
        if (s) {
          this.ctm.copyFrom(s.ctm);
          this.ts = s.ts;
        }
        return;
      }
      case OP.cm:
        if (ops.length >= 6) {
          this.ctm.preMul(
            this.num(ops, 0),
            this.num(ops, 1),
            this.num(ops, 2),
            this.num(ops, 3),
            this.num(ops, 4),
            this.num(ops, 5),
          );
        }
        return;

      case OP.BT:
        this.tm.identity();
        this.tlm.identity();
        return;
      case OP.ET:
        return;

      case OP.Tf: {
        this.ts.size = this.num(ops, 1);
        const fname = ops[0];
        if (fname && typeof fname === "object" && "id" in fname && resources) {
          const fonts = this.doc.dict(resources.get(nFontRes));
          const fd = fonts && isName(fname) ? this.doc.dict(fonts.get(fname)) : null;
          this.ts.font = fd ? loadFont(this.doc, fd) : null;
        }
        return;
      }
      case OP.Tc:
        this.ts.charSpacing = this.num(ops, 0);
        return;
      case OP.Tw:
        this.ts.wordSpacing = this.num(ops, 0);
        return;
      case OP.Tz:
        this.ts.hscale = this.num(ops, 0) / 100;
        return;
      case OP.TL:
        this.ts.leading = this.num(ops, 0);
        return;
      case OP.Ts:
        this.ts.rise = this.num(ops, 0);
        return;
      // Tr (render mode) is deliberately ignored: pdfium's text page includes invisible text
      // (mode 3), which is exactly the OCR layer a caller wants, so there is nothing to track.

      case OP.Td:
        this.tlm.preTranslate(this.num(ops, 0), this.num(ops, 1));
        this.tm.copyFrom(this.tlm);
        return;
      case OP.TD:
        this.ts.leading = -this.num(ops, 1);
        this.tlm.preTranslate(this.num(ops, 0), this.num(ops, 1));
        this.tm.copyFrom(this.tlm);
        return;
      case OP.Tm:
        if (ops.length >= 6) {
          this.tlm.setTo(
            this.num(ops, 0),
            this.num(ops, 1),
            this.num(ops, 2),
            this.num(ops, 3),
            this.num(ops, 4),
            this.num(ops, 5),
          );
          this.tm.copyFrom(this.tlm);
        }
        return;
      case OP.Tstar:
        this.tlm.preTranslate(0, -this.ts.leading);
        this.tm.copyFrom(this.tlm);
        return;

      case OP.Tj:
        if (ops[0] instanceof PdfString) this.show(ops[0].bytes);
        return;
      case OP.quote:
        this.tlm.preTranslate(0, -this.ts.leading);
        this.tm.copyFrom(this.tlm);
        if (ops[0] instanceof PdfString) this.show(ops[0].bytes);
        return;
      case OP.dquote:
        this.ts.wordSpacing = this.num(ops, 0);
        this.ts.charSpacing = this.num(ops, 1);
        this.tlm.preTranslate(0, -this.ts.leading);
        this.tm.copyFrom(this.tlm);
        if (ops[2] instanceof PdfString) this.show(ops[2].bytes);
        return;
      case OP.TJ: {
        const arr = ops[0];
        if (!isArray(arr)) return;
        for (const el of arr) {
          if (typeof el === "number") {
            const tx = (-el / 1000) * this.ts.size * this.ts.hscale;
            this.tm.preTranslate(tx, 0);
          } else if (el instanceof PdfString) {
            this.show(el.bytes);
          }
        }
        return;
      }

      case OP.Do: {
        const xname = ops[0];
        if (!xname || typeof xname !== "object" || !("id" in xname) || !resources) return;
        const xobjs = this.doc.dict(resources.get(nXObject));
        const xo = xobjs && isName(xname) ? this.doc.resolve(xobjs.get(xname)) : undefined;
        if (!isStream(xo)) return;
        const stream = xo;
        if (this.doc.resolve(stream.get(N.Subtype)) !== nFormType) return;
        if (seen.has(stream)) return; // guard against self-referencing forms
        seen.add(stream);
        const mx = this.doc.array(stream.get(nMatrixKey));
        const sub = this.ctm.clone();
        if (mx && mx.length >= 6) {
          sub.preMul(
            this.doc.numberOf(mx[0], 1),
            this.doc.numberOf(mx[1], 0),
            this.doc.numberOf(mx[2], 0),
            this.doc.numberOf(mx[3], 1),
            this.doc.numberOf(mx[4], 0),
            this.doc.numberOf(mx[5], 0),
          );
        }
        const res = this.doc.dict(stream.get(N.Resources)) ?? resources;
        const savedTm = this.tm.clone(),
          savedTlm = this.tlm.clone(),
          savedTs = { ...this.ts };
        try {
          this.run(this.doc.streamData(stream), res, sub, depth + 1, seen);
        } catch {
          /* a broken XObject should not lose the rest of the page */
        }
        this.tm.copyFrom(savedTm);
        this.tlm.copyFrom(savedTlm);
        this.ts = savedTs;
        seen.delete(stream);
        return;
      }

      case OP.BI:
        // Inline image: binary data between ID and EI would derail the lexer. Skip past it.
        skipInlineImage(lex, data);
        return;

      default:
        return;
    }
  }

  /** Emit one box per glyph and advance the text matrix.
   *
   * Synthetic spaces: a PDF has no notion of a word. Producers position runs with Td/TJ offsets
   * and simply never emit a space byte, so "APPENDIX" and "B" arrive as adjacent glyphs with a gap
   * between them. pdfium's text page inserts a space when that gap is wide enough, and any
   * consumer that segments words — canopy's nearby-text among them — depends on it. Emitting
   * glyphs verbatim yields "APPENDIXB" and silently corrupts every window query. */
  private show(bytes: Uint8Array): void {
    const ts = this.ts;
    const font = ts.font;
    if (!font || bytes.length === 0) return;

    for (let p = 0; p < bytes.length;) {
      const g = font.glyphAt(bytes, p);
      p += Math.max(1, g.nBytes);

      // Trm = [size*hscale, 0, 0, size, 0, rise] · Tm · CTM, expanded into scalars. The zeros in
      // the first matrix collapse most of the products away.
      const sa = ts.size * ts.hscale,
        sd = ts.size,
        sf = ts.rise;
      const tm = this.tm,
        ctm = this.ctm;
      const ma = sa * tm.a,
        mb = sa * tm.b;
      const mc = sd * tm.c,
        md = sd * tm.d;
      const me = sf * tm.c + tm.e,
        mf = sf * tm.d + tm.f;

      const A = ma * ctm.a + mb * ctm.c,
        B = ma * ctm.b + mb * ctm.d;
      const C = mc * ctm.a + md * ctm.c,
        D = mc * ctm.b + md * ctm.d;
      const E = me * ctm.a + mf * ctm.c + ctm.e,
        F = me * ctm.b + mf * ctm.d + ctm.f;

      const originX = E,
        originY = F; // Trm applied to (0, 0)
      const advEndX = A * g.width + E;
      // Effective glyph size on the page, so thresholds work under any CTM scale.
      const scale = Math.hypot(C, D) || Math.abs(ts.size) || 1;

      if (Number.isFinite(this.lastX)) {
        const dy = Math.abs(originY - this.lastY);
        const dx = originX - this.lastX;
        // Three ways a word ends: the baseline moved (new line), the pen jumped forward far
        // enough to read as a gap, or the pen jumped *backwards* — which is how producers lay out
        // columns, drawing "*ZIP Code" before "*State" before "*City" on one baseline. Testing
        // only forward gaps merges those into "Code*State*City" and corrupts every window query
        // over that row. Small negative deltas are kerning, not a jump.
        const newLine = dy > 0.3 * scale;
        if (
          newLine ||
          dx > wordGapThreshold(this.lastWidth, g.width) * scale ||
          dx < -0.5 * scale
        ) {
          this.emitSpace(this.lastX, originX, originY, newLine || dx < 0);
        }
      }

      // pdfium reports 0 for glyphs it cannot map; matching that keeps the two comparable, and
      // canopy's word segmentation already treats 0 as a break.
      const uni = uniOf(g.unicode);

      // Vertical extent: the glyph's *ink*, not the full em. pdfium reports the real outline
      // bbox; spanning ascent→descent for every glyph makes boxes tall enough to reach into the
      // line above and below, which silently pulls extra words into window queries. Without the
      // outlines the best available approximation is the glyph's class — cap, x-height, or
      // descender — from CapHeight/XHeight in the font descriptor.
      const [yLo, yHi] = inkBand(uni, font);
      const x1c = A * g.width; // x contribution of the advance
      const loX = C * yLo + E,
        loY = D * yLo + F; // corner at (0, yLo)
      const hiX = C * yHi + E,
        hiY = D * yHi + F; // corner at (0, yHi)
      const c1x = loX,
        c1y = loY;
      const c2x = loX + x1c,
        c2y = loY + B * g.width;
      const c3x = hiX,
        c3y = hiY;
      const c4x = hiX + x1c,
        c4y = hiY + B * g.width;

      if (!g.isSpace) {
        this.out.push({
          code: g.code,
          unicode: uni,
          box: [
            Math.min(c1x, c2x, c3x, c4x),
            Math.min(c1y, c2y, c3y, c4y),
            Math.max(c1x, c2x, c3x, c4x),
            Math.max(c1y, c2y, c3y, c4y),
          ],
        });
      } else {
        this.out.push({ code: 32, unicode: 32, box: [originX, originY, advEndX, originY] });
      }

      this.lastX = advEndX;
      this.lastY = originY;
      this.lastWidth = g.width;

      const adv =
        (g.width * ts.size + ts.charSpacing + (g.isSpace ? ts.wordSpacing : 0)) * ts.hscale;
      this.tm.preTranslate(adv, 0);
    }
  }

  /** A zero-height box spanning the gap. Only its whitespace-ness matters to word segmentation,
   * but giving it real coordinates keeps it from being pulled into unrelated windows. */
  private emitSpace(fromX: number, toX: number, y: number, collapse: boolean): void {
    // A forward gap gets a box spanning it; a line change or backward jump gets a zero-width box
    // at the destination, since the intervening span is not whitespace on the page.
    const x0 = Math.min(fromX, toX),
      x1 = Math.max(fromX, toX);
    this.out.push({ code: 32, unicode: 32, box: [collapse ? toX : x0, y, collapse ? toX : x1, y] });
  }
}

function uniOf(u: number): number {
  return u > 0 && u <= 0x10ffff ? u : 0;
}

/** Minimum horizontal gap, in em, that counts as a word break.
 *
 * Taken from pdfium's CPDF_TextPage::ProcessInsertObject: the threshold derives from the wider of
 * the two adjacent glyphs, then passes through a piecewise normalisation that keeps the result
 * near 0.125–0.15em across the whole width range. Sizing it from the font alone (a flat fraction)
 * is too coarse — the same absolute gap means different things after an `i` and after a `W`. */
function wordGapThreshold(prevWidthEm: number, thisWidthEm: number): number {
  const milli = Math.max(prevWidthEm, thisWidthEm) * 1000;
  const normalised =
    milli < 400 ? milli / 2 : milli < 700 ? milli / 4 : milli < 800 ? milli / 5 : milli / 6;
  return normalised / 1000;
}

/** Descenders and x-height-only lowercase, as Unicode sets. Latin coverage only — anything else
 * falls back to the full ascent/descent band, which is the conservative choice. */
const DESCENDERS = new Set([0x67, 0x6a, 0x70, 0x71, 0x79, 0x51, 0x2c, 0x3b, 0x40]); // g j p q y Q , ; @
// grouped to show the character classes
// oxfmt-ignore
const XHEIGHT = new Set([
  0x61,
  0x63,
  0x65,
  0x6d,
  0x6e,
  0x6f,
  0x72,
  0x73,
  0x75,
  0x76,
  0x77,
  0x78,
  0x7a, // acemnorsuvwxz
]);

/** Vertical ink band of a glyph, in em units relative to the baseline. */
function inkBand(
  u: number,
  font: { ascent: number; descent: number; capHeight: number; xHeight: number },
): [number, number] {
  if (u === 0) return [font.descent, font.ascent];
  if (DESCENDERS.has(u)) return [font.descent, font.xHeight];
  if (XHEIGHT.has(u)) return [0, font.xHeight];
  // Caps, digits, and ascending lowercase (b d f h k l t) all reach cap height.
  if (
    (u >= 0x41 && u <= 0x5a) ||
    (u >= 0x30 && u <= 0x39) ||
    u === 0x62 ||
    u === 0x64 ||
    u === 0x66 ||
    u === 0x68 ||
    u === 0x6b ||
    u === 0x6c ||
    u === 0x74
  ) {
    return [0, font.capHeight];
  }
  if (u >= 0x20 && u <= 0x7e) return [0, font.capHeight]; // punctuation and symbols
  return [font.descent, font.ascent]; // non-Latin: stay conservative
}

/** 1- and 2-byte operator names packed into an integer. Anything longer is an operator this
 * interpreter does not act on (BDC, EMC, SCN, …), and folds to 0. */
function opCode(data: Uint8Array, start: number, end: number): number {
  const len = end - start;
  if (len === 1) return data[start]!;
  if (len === 2) return (data[start]! << 8) | data[start + 1]!;
  return 0;
}

const C2 = (a: string, b: string): number => (a.charCodeAt(0) << 8) | b.charCodeAt(0);
const OP = {
  q: 0x71,
  Q: 0x51,
  cm: C2("c", "m"),
  BT: C2("B", "T"),
  ET: C2("E", "T"),
  Tf: C2("T", "f"),
  Tc: C2("T", "c"),
  Tw: C2("T", "w"),
  Tz: C2("T", "z"),
  TL: C2("T", "L"),
  Ts: C2("T", "s"),
  Tr: C2("T", "r"),
  Td: C2("T", "d"),
  TD: C2("T", "D"),
  Tm: C2("T", "m"),
  Tstar: C2("T", "*"),
  Tj: C2("T", "j"),
  TJ: C2("T", "J"),
  quote: 0x27,
  dquote: 0x22,
  Do: C2("D", "o"),
  BI: C2("B", "I"),
} as const;

/** Advance the lexer past an inline image's binary payload. */
function skipInlineImage(lex: Lexer, data: Uint8Array): void {
  // Find `ID`, then scan for whitespace-delimited `EI`.
  let p = lex.pos;
  while (p < data.length - 1) {
    if (data[p] === 0x49 && data[p + 1] === 0x44) {
      p += 2;
      break;
    } // "ID"
    p++;
  }
  if (p < data.length && IS_WS[data[p]!]) p++;
  for (;;) {
    const at = indexOfBytes(data, EI, p);
    if (at < 0) {
      lex.pos = data.length;
      return;
    }
    const before = at > 0 ? data[at - 1]! : 0x20;
    const after = at + 2 < data.length ? data[at + 2]! : 0x20;
    if (IS_WS[before] && (IS_WS[after] || after === 0x2f || after === 0x5b)) {
      lex.pos = at + 2;
      return;
    }
    p = at + 2;
  }
}

/** Concatenated content streams of a page, separated so tokens cannot merge across boundaries. */
function pageContent(doc: PdfDocument, page: PdfDict): Uint8Array {
  const c = doc.resolve(page.get(N.Contents));
  const parts: Uint8Array[] = [];
  if (isStream(c)) parts.push(doc.streamData(c));
  else if (isArray(c)) {
    for (const el of c) {
      const s = doc.resolve(el);
      if (isStream(s)) parts.push(doc.streamData(s));
    }
  }
  if (parts.length === 1) return parts[0]!;
  let total = 0;
  for (const p of parts) total += p.length + 1;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
    out[o++] = 0x0a;
  }
  return out;
}

/** Every glyph on a page, in content order, with page-space boxes. */
export function extractGlyphs(
  doc: PdfDocument,
  pageIndex: number,
  opts: { allowRestricted?: boolean } = {},
): TextGlyph[] {
  // Text extraction is /P bit 5. Most USCIS forms permit filling and forbid copying, so this is
  // the restriction a form pipeline is most likely to trip over without noticing.
  if (!doc.permissions.copy && !opts.allowRestricted) {
    throw new PermissionDenied("extracting text", doc.permissions);
  }
  const page = doc.pages()[pageIndex];
  if (!page) return [];
  const resources = doc.dict(doc.inherited(page, N.Resources));
  const interp = new Interp(doc);
  try {
    interp.run(pageContent(doc, page), resources, new Mat(), 0, new Set());
  } catch {
    /* return whatever we got */
  }
  return interp.out;
}
