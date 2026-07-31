/** Appearance stream generation for text fields.
 *
 * Setting /V alone leaves the field blank until a viewer honours /NeedAppearances — and pdfium's
 * FPDF_RenderPageBitmap does not, which is exactly the limitation canopy-ts/test/unit/fill.test.ts
 * documents. So a filler that only writes /V produces a document that looks empty in the render
 * path canopy actually uses. This builds the /AP /N Form XObject instead.
 *
 * Scope: single-line and multiline text fields, /Q alignment, auto-size (/DA font size 0), and
 * comb fields. Text is measured with the /DA font's own widths, resolved through the AcroForm /DR
 * — not with a blanket Helvetica assumption, which mis-sizes every field whose /DA names something
 * else. Not covered: rich text (/RV) and choice/button appearances. */
import { N, nameOf, type Name } from "../core/names.ts";
import {
  PdfDict,
  PdfStream,
  refOf,
  isRef,
  isNum,
  isStream,
  isString,
  type PdfValue,
} from "../core/objects.ts";
import { standard14, stdCharWidth } from "../text/metrics.ts";
import { readOps, opNumber, fmtNumber, ContentBuilder } from "../core/content-ops.ts";
import { loadFont, type Font } from "../text/font.ts";
import type { PdfDocument } from "../doc/doc.ts";

const nHelv = /* @__PURE__ */ nameOf("Helv");
const nDR = /* @__PURE__ */ nameOf("DR");
const nFont = /* @__PURE__ */ nameOf("Font");
const nQ = /* @__PURE__ */ nameOf("Q");
const nXObject = /* @__PURE__ */ nameOf("XObject");
const nForm = /* @__PURE__ */ nameOf("Form");
const nBBox = /* @__PURE__ */ nameOf("BBox");
const nMatrix = /* @__PURE__ */ nameOf("Matrix");
const nType1 = /* @__PURE__ */ nameOf("Type1");
const nBaseFont = /* @__PURE__ */ nameOf("BaseFont");
const nHelvetica = /* @__PURE__ */ nameOf("Helvetica");
const nEncoding = /* @__PURE__ */ nameOf("Encoding");
const nWinAnsi = /* @__PURE__ */ nameOf("WinAnsiEncoding");
const nSubtypeVal = /* @__PURE__ */ nameOf("Subtype");

/** Field flag bits (PDF 32000-1 Table 228), 1-based in the spec. */
export const FF_MULTILINE = 1 << 12;
export const FF_COMB = 1 << 24;

export interface DefaultAppearance {
  fontName: Name;
  fontSize: number; // 0 means auto-size
  colorOps: string; // e.g. "0 g" or "0 0 1 rg", replayed verbatim
  /** Measurement function for this font, in text-space units at the given size. Resolved from the
   * font's own /Widths when /DR names a real font object, so auto-sizing is correct for faces that
   * are not Helvetica — HelveticaLTStd-Bold and Courier measure very differently. */
  measure: (s: string, size: number) => number;
  /** Vertical metrics of the resolved face, in em. Courier and Times differ from Helvetica by
   * enough to shift a baseline visibly, so these travel with the font rather than being module
   * constants. */
  ascent: number;
  descent: number;
}

const HELV_STD = /* @__PURE__ */ standard14("Helvetica");

function stdMeasure(m: ReturnType<typeof standard14>): (s: string, size: number) => number {
  return (s, size) => {
    let w = 0;
    for (let i = 0; i < s.length; i++) w += stdCharWidth(m, s.charCodeAt(i));
    return (w * size) / 1000;
  };
}

/** Width of a string under a loaded font. Appearance text is written as single-byte codes, so the
 * character code is the byte — the same lookup the font uses when reading. */
function measureWithFont(font: Font, s: string, size: number): number {
  let w = 0;
  const buf = new Uint8Array(1);
  for (let i = 0; i < s.length; i++) {
    buf[0] = s.charCodeAt(i) & 0xff;
    w += font.glyphAt(buf, 0).width;
  }
  return w * size;
}

/** Parse a /DA string.
 *
 * /DA is a content-stream fragment, so it is tokenized with the content lexer rather than split on
 * whitespace. That is not tidiness: the lexer decodes `#xx` name escapes (so `/F#20A` resolves to
 * the same interned name as the /DR key `F A`, which string-splitting got wrong) and honours `%`
 * comments (so a commented-out /DA is not treated as live). Strings and arrays cannot be mistaken
 * for operands either. */
export function parseDA(da: string): DefaultAppearance {
  let fontName: Name = nHelv;
  let fontSize = 0;
  let colorOps = "0 g";

  const bytes = Uint8Array.from(da, (c) => c.charCodeAt(0) & 0xff);
  for (const { op, operands } of readOps(bytes, 4096)) {
    switch (op) {
      case "Tf": {
        // The font operand is a real name token, already `#xx`-decoded and interned.
        // The font operand is the last name before the operator; scan back for it.
        for (let i = operands.length - 1; i >= 0; i--) {
          const nm = operands[i]!.name;
          if (nm) {
            fontName = nm;
            break;
          }
        }
        const size = opNumber(operands[operands.length - 1]);
        if (Number.isFinite(size)) fontSize = size;
        break;
      }
      case "g":
        colorOps = `${fmtNumber(opNumber(operands[operands.length - 1]))} g`;
        break;
      case "rg":
        colorOps = `${operands.slice(-3).map(opNumber).map(fmtNumber).join(" ")} rg`;
        break;
      case "k":
        colorOps = `${operands.slice(-4).map(opNumber).map(fmtNumber).join(" ")} k`;
        break;
      default:
        break; // Tm, Tc, comments, anything else: not ours to replay
    }
  }
  return {
    fontName,
    fontSize,
    colorOps,
    measure: stdMeasure(HELV_STD),
    ascent: HELV_STD.ascent,
    descent: HELV_STD.descent,
  };
}

/** /DA lookup walks the field tree and then falls back to the AcroForm default. */
export function defaultAppearanceFor(doc: PdfDocument, field: PdfDict): DefaultAppearance {
  const own = doc.resolve(doc.inherited(field, N.DA));
  const af = doc.acroForm;
  const afDa = af ? doc.resolve(af.get(N.DA)) : undefined;
  const da = isString(own)
    ? parseDA(own.text)
    : isString(afDa)
      ? parseDA(afDa.text)
      : {
          fontName: nHelv,
          fontSize: 0,
          colorOps: "0 g",
          measure: stdMeasure(HELV_STD),
          ascent: HELV_STD.ascent,
          descent: HELV_STD.descent,
        };
  const resolved = measurerFor(doc, da.fontName);
  da.measure = resolved.measure;
  da.ascent = resolved.ascent;
  da.descent = resolved.descent;
  return da;
}

/** Prefer the font object named by /DR — its /Widths are authoritative. Falling back to the
 * base-14 tables by name is still better than assuming Helvetica for everything. */
function measurerFor(
  doc: PdfDocument,
  fontName: Name,
): {
  measure: (s: string, size: number) => number;
  ascent: number;
  descent: number;
} {
  const af = doc.acroForm;
  const dr = af ? doc.dict(af.get(nDR)) : null;
  const drFonts = dr ? doc.dict(dr.get(nFont)) : null;
  const fd = drFonts ? doc.dict(drFonts.get(fontName)) : null;
  if (fd) {
    const font: Font = loadFont(doc, fd);
    return {
      measure: (s, size) => measureWithFont(font, s, size),
      ascent: font.ascent,
      descent: font.descent,
    };
  }
  const std = standard14(fontName.text);
  return { measure: stdMeasure(std), ascent: std.ascent, descent: std.descent };
}

function wrapLines(
  text: string,
  maxWidth: number,
  size: number,
  measure: (s: string, n: number) => number,
): string[] {
  const paras = text.split(/\r\n|\r|\n/);
  const out: string[] = [];
  for (const para of paras) {
    if (para === "") {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of para.split(" ")) {
      const cand = line === "" ? word : line + " " + word;
      if (measure(cand, size) <= maxWidth || line === "") line = cand;
      else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out;
}

export interface AppearanceInput {
  rect: [number, number, number, number];
  value: string;
  flags: number;
  quadding: number; // /Q — 0 left, 1 centre, 2 right
  maxLen: number | null; // for comb fields
  da: DefaultAppearance;
}

/** Build the content stream for a text field's normal appearance. Coordinates are local to the
 * XObject, whose BBox is the rect translated to the origin. */
export function buildTextAppearance(input: AppearanceInput): {
  content: string;
  w: number;
  h: number;
} {
  const { rect, value, flags, quadding, maxLen, da } = input;
  const w = Math.abs(rect[2] - rect[0]);
  const h = Math.abs(rect[3] - rect[1]);
  const pad = 1;
  const inner = Math.max(0, w - 2 * pad - 2);
  const multiline = (flags & FF_MULTILINE) !== 0;
  const comb = (flags & FF_COMB) !== 0 && maxLen !== null && maxLen > 0;

  let size = da.fontSize;
  if (size <= 0) {
    // Auto-size. Fit the line height first, then shrink until the text fits the width.
    size = multiline ? 12 : Math.min(12, (h - 2 * pad) / (da.ascent - da.descent));
    if (!multiline && value.length > 0 && inner > 0) {
      const natural = da.measure(value, size);
      if (natural > inner) size = Math.max(1, (size * inner) / natural);
    }
    size = Math.max(1, Math.min(size, 12));
  }

  const cb = new ContentBuilder();
  cb.beginMarked("Tx")
    .save()
    .rect(pad, pad, Math.max(0, w - 2 * pad), Math.max(0, h - 2 * pad))
    .clip()
    .beginText()
    .font(da.fontName, size)
    .raw(da.colorOps);

  if (comb) {
    // One glyph per cell, each centred in its cell.
    const cell = w / maxLen!;
    const baseline = (h - size * (da.ascent + da.descent)) / 2;
    for (let i = 0; i < Math.min(value.length, maxLen!); i++) {
      const ch = value[i]!;
      const cx = cell * i + (cell - da.measure(ch, size)) / 2;
      cb.textMatrix(1, 0, 0, 1, cx, baseline).show(ch);
    }
  } else if (multiline) {
    const leading = size * 1.15;
    const lines = wrapLines(value, inner, size, da.measure);
    let y = h - pad - size * da.ascent;
    for (const line of lines) {
      if (y < -leading) break; // ran out of box
      const x = pad + 1 + alignOffset(line, size, inner, quadding, da.measure);
      cb.textMatrix(1, 0, 0, 1, x, y).show(line);
      y -= leading;
    }
  } else {
    // Vertically centre the single line on its visual middle, not on the baseline.
    const baseline = (h - size * (da.ascent + da.descent)) / 2;
    const x = pad + 1 + alignOffset(value, size, inner, quadding, da.measure);
    cb.textMatrix(1, 0, 0, 1, x, baseline).show(value);
  }

  cb.endText().restore().endMarked();
  return { content: cb.toString(), w, h };
}

function alignOffset(
  line: string,
  size: number,
  inner: number,
  quadding: number,
  measure: (s: string, n: number) => number,
): number {
  if (quadding === 0 || inner <= 0) return 0;
  const tw = measure(line, size);
  if (quadding === 1) return Math.max(0, (inner - tw) / 2);
  if (quadding === 2) return Math.max(0, inner - tw);
  return 0;
}

/** Ensure the AcroForm /DR has a font resource under `name`, creating a Helvetica Type1 if not,
 * and return a resource dict usable by the appearance XObject. */
function resourcesFor(doc: PdfDocument, fontName: Name): PdfDict {
  const res = new PdfDict();
  const fonts = new PdfDict();

  const af = doc.acroForm;
  const dr = af ? doc.dict(af.get(nDR)) : null;
  const drFonts = dr ? doc.dict(dr.get(nFont)) : null;
  const existing = drFonts ? drFonts.get(fontName) : undefined;

  if (existing !== undefined) {
    // Reference the document's own font object rather than embedding a second copy — canopy's
    // s6 spike found mupdf emitting one duplicate font per button widget, which is the trap here.
    fonts.set(fontName, existing);
  } else {
    const f = new PdfDict();
    f.set(N.Type, nFont);
    f.set(nSubtypeVal, nType1);
    f.set(nBaseFont, nHelvetica);
    f.set(nEncoding, nWinAnsi);
    fonts.set(fontName, refOf(doc.alloc(f), 0));
  }
  res.set(nFont, fonts);
  return res;
}

/** Build and attach /AP /N for one widget. Returns the object number of the new appearance
 * stream so the caller can mark it dirty. */
export function setTextAppearance(
  doc: PdfDocument,
  widget: PdfDict,
  field: PdfDict,
  value: string,
): number | null {
  const rect = doc.rect(widget.get(N.Rect));
  if (!rect) return null;

  const da = defaultAppearanceFor(doc, field);
  const flags = doc.numberOf(doc.inherited(field, N.Ff), 0);
  const qRaw = doc.resolve(doc.inherited(field, nQ));
  const maxRaw = doc.resolve(doc.inherited(field, N.MaxLen));

  const { content, w, h } = buildTextAppearance({
    rect,
    value,
    flags,
    quadding: isNum(qRaw) ? qRaw : 0,
    maxLen: isNum(maxRaw) ? maxRaw : null,
    da,
  });

  const stream = new PdfStream();
  stream.set(N.Type, nXObject);
  stream.set(nSubtypeVal, nForm);
  stream.set(nBBox, [0, 0, w, h]);
  stream.set(nMatrix, [1, 0, 0, 1, 0, 0]);
  stream.set(N.Resources, resourcesFor(doc, da.fontName));
  stream.rawOverride = Uint8Array.from(content, (c) => c.charCodeAt(0) & 0xff);

  // Reuse the widget's existing /AP /N object if there is one. Allocating a fresh object on every
  // call would leak one appearance stream per setText — invisible on a single fill, but a live
  // handle that re-sets the same field grows the update without bound.
  const existingAp = doc.dict(widget.get(N.AP));
  const existingN = existingAp?.get(N.N);
  const reuse = isRef(existingN) ? existingN.num : -1;

  let num: number;
  if (reuse >= 0) {
    num = reuse;
    doc.update(num, stream);
  } else {
    num = doc.alloc(stream);
    const ap = new PdfDict();
    ap.set(N.N, refOf(num, 0));
    widget.set(N.AP, ap);
  }
  return num;
}

// ---------------------------------------------------------------- button & choice appearances

const nMK = /* @__PURE__ */ nameOf("MK");
const nCA = /* @__PURE__ */ nameOf("CA");
const nBG = /* @__PURE__ */ nameOf("BG");
const nBC = /* @__PURE__ */ nameOf("BC");
const nBS = /* @__PURE__ */ nameOf("BS");
const nW = /* @__PURE__ */ nameOf("W");
const nZaDb = /* @__PURE__ */ nameOf("ZaDb");
const nOffState = /* @__PURE__ */ nameOf("Off");
const nXObj = /* @__PURE__ */ nameOf("XObject");
const nFormSub = /* @__PURE__ */ nameOf("Form");
const nBBoxKey = /* @__PURE__ */ nameOf("BBox");
const nZapfDingbatsFont = /* @__PURE__ */ nameOf("ZapfDingbats");
const nType1Font = /* @__PURE__ */ nameOf("Type1");
const nBaseFontKey = /* @__PURE__ */ nameOf("BaseFont");

/** ZapfDingbats glyphs a /MK /CA caption can select (PDF 32000-1 12.7.4.2.4). */
const CAPTION_GLYPH: Record<string, string> = {
  "4": "4", // check
  "8": "8", // cross
  l: "l", // filled circle — the radio default
  n: "n", // filled square
  u: "u", // diamond
  H: "H", // star
};

/** A colour operator from a /MK entry: 1 component is grey, 3 is RGB, 4 is CMYK. */
function colorOp(doc: PdfDocument, v: PdfValue | undefined, stroke: boolean): string | null {
  const arr = doc.array(v);
  if (!arr || arr.length === 0) return null; // an empty array means "no colour", not black
  const n = arr.map((x) => doc.numberOf(x, 0));
  const op =
    n.length === 1
      ? stroke
        ? "G"
        : "g"
      : n.length === 3
        ? stroke
          ? "RG"
          : "rg"
        : n.length === 4
          ? stroke
            ? "K"
            : "k"
          : null;
  return op ? `${n.map(fmtNumber).join(" ")} ${op}` : null;
}

/** Build one appearance-state stream for a button. */
function buttonStateStream(
  doc: PdfDocument,
  w: number,
  h: number,
  body: string,
  zadbRef: PdfValue,
): PdfValue {
  const s = new PdfStream();
  s.set(N.Type, nXObj);
  s.set(N.Subtype, nFormSub);
  s.set(nBBoxKey, [0, 0, w, h]);
  const fonts = new PdfDict();
  fonts.set(nZaDb, zadbRef);
  const res = new PdfDict();
  res.set(nFont, fonts);
  s.set(N.Resources, res);
  s.rawOverride = Uint8Array.from(body, (c) => c.charCodeAt(0) & 0xff);
  return refOf(doc.alloc(s), 0);
}

/** Reuse the AcroForm /DR ZapfDingbats if there is one, rather than adding another font object. */
function zapfRef(doc: PdfDocument): PdfValue {
  const af = doc.acroForm;
  const dr = af ? doc.dict(af.get(nDR)) : null;
  const drFonts = dr ? doc.dict(dr.get(nFont)) : null;
  const existing = drFonts?.get(nZaDb);
  if (existing !== undefined) return existing;
  const f = new PdfDict();
  f.set(N.Type, nFont);
  f.set(N.Subtype, nType1Font);
  f.set(nBaseFontKey, nZapfDingbatsFont);
  return refOf(doc.alloc(f), 0);
}

/** Generate /AP /N for a checkbox or radio widget.
 *
 * A button has no text to lay out, so without an explicit /AP it renders as nothing even when /V
 * and /AS say it is on. Empty government forms ship exactly like that — every IRS form in the
 * corpus omits /AP entirely — so checking a box on one produced a document that looked unchanged.
 *
 * Honours /MK: background fill, border colour, and the /CA caption character that selects which
 * ZapfDingbats glyph means "on" (check, cross, circle, square, diamond, star).
 */
export function setButtonAppearance(
  doc: PdfDocument,
  widget: PdfDict,
  onState: string,
  kind: "checkbox" | "radio",
): number | null {
  const rect = doc.rect(widget.get(N.Rect));
  if (!rect) return null;
  const w = rect[2] - rect[0],
    h = rect[3] - rect[1];
  if (!(w > 0 && h > 0)) return null;

  const mk = doc.dict(widget.get(nMK));
  const bg = mk ? colorOp(doc, mk.get(nBG), false) : null;
  const bc = mk ? colorOp(doc, mk.get(nBC), true) : null;
  const bs = doc.dict(widget.get(nBS));
  const bw = bs ? doc.numberOf(bs.get(nW), 1) : 1;

  const capRaw = mk ? doc.resolve(mk.get(nCA)) : undefined;
  const cap = isString(capRaw) ? capRaw.text.trim() : "";
  const glyph = CAPTION_GLYPH[cap] ?? (kind === "radio" ? "l" : "4");

  // Shared chrome: background then border, drawn identically in both states so toggling only
  // adds or removes the mark.
  const chrome = (cb: ContentBuilder): void => {
    if (bg) cb.raw(bg).rect(0, 0, w, h).fill();
    if (bc && bw > 0)
      cb.raw(bc)
        .lineWidth(bw)
        .rect(bw / 2, bw / 2, w - bw, h - bw)
        .stroke();
  };

  const size = Math.max(1, Math.min(w, h) * 0.8);
  // ZapfDingbats check and circle are both about 0.79em wide.
  const tx = (w - size * 0.79) / 2;
  const ty = (h - size * 0.7) / 2;
  const onCb = new ContentBuilder().save();
  chrome(onCb);
  onCb.beginText().font(nZaDb, size).gray(0).moveText(tx, ty).show(glyph).endText().restore();
  const on = onCb.toString();

  const offCb = new ContentBuilder().save();
  chrome(offCb);
  const off = offCb.restore().toString();

  const zadb = zapfRef(doc);
  const states = new PdfDict();
  states.set(nameOf(onState), buttonStateStream(doc, w, h, on, zadb));
  states.set(nOffState, buttonStateStream(doc, w, h, off, zadb));

  const ap = new PdfDict();
  ap.set(N.N, states);
  widget.set(N.AP, ap);
  return 1;
}

/** Does this widget already carry a usable appearance for `state`? */
export function hasAppearanceState(doc: PdfDocument, widget: PdfDict, state: string): boolean {
  const ap = doc.dict(widget.get(N.AP));
  const n = ap ? doc.resolve(ap.get(N.N)) : undefined;
  if (!n || typeof n !== "object") return false;
  if (isStream(n)) return true;
  const sub = doc.dict(n);
  return sub ? sub.has(nameOf(state)) : false;
}
