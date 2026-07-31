/** Synthesize AcroForm widgets into a flat PDF.
 *
 * This is the detector's output path: boxes in, a fillable form out. The field contract mirrors
 * canopy-ts/src/fill/synthesize.ts exactly (SynthField, skip reasons, /T uniquing, radio groups as
 * one parent with per-option kids) so the two are interchangeable.
 *
 * Unlike the mupdf implementation this authors plain dictionaries. mupdf needs createAnnotation()
 * because its form layer keeps its own annotation list; owning the object graph means an /Annots
 * entry *is* the widget, with no parallel bookkeeping to keep in sync. */
import { N, nameOf, type Name } from "../core/names.ts";
import {
  PdfDict,
  PdfStream,
  pdfText as str,
  refOf,
  isRef,
  type PdfValue,
} from "../core/objects.ts";
import {
  FF_READONLY,
  FF_RADIO,
  FF_COMBO,
  FF_MULTILINE,
  FF_COMB,
  FF_NO_TOGGLE_OFF,
  optionStateName,
} from "./widgets.ts";
import { ContentBuilder } from "../core/content-ops.ts";
import type { PdfDocument } from "../doc/doc.ts";

const nAnnot = /* @__PURE__ */ nameOf("Annot");
const nDR = /* @__PURE__ */ nameOf("DR");
const nFontRes = /* @__PURE__ */ nameOf("Font");
const nHelv = /* @__PURE__ */ nameOf("Helv");
const nZaDb = /* @__PURE__ */ nameOf("ZaDb");
const nType1 = /* @__PURE__ */ nameOf("Type1");
const nBaseFont = /* @__PURE__ */ nameOf("BaseFont");
const nHelvetica = /* @__PURE__ */ nameOf("Helvetica");
const nZapfDingbats = /* @__PURE__ */ nameOf("ZapfDingbats");
const nEncodingName = /* @__PURE__ */ nameOf("Encoding");
const nWinAnsi = /* @__PURE__ */ nameOf("WinAnsiEncoding");
const nXObject = /* @__PURE__ */ nameOf("XObject");
const nFormName = /* @__PURE__ */ nameOf("Form");
const nBBox = /* @__PURE__ */ nameOf("BBox");
const nOff = /* @__PURE__ */ nameOf("Off");
const nP = /* @__PURE__ */ nameOf("P");
const nNeedApp = /* @__PURE__ */ nameOf("NeedAppearances");

const CHECK_GLYPH = "4"; // ZapfDingbats check mark
const RADIO_GLYPH = "l"; // ZapfDingbats filled circle
const DEFAULT_DA = "/Helv 0 Tf 0 g"; // size 0 = auto-size to the rect

export interface SynthField {
  key: string;
  label?: string | null;
  /** PDF points, [x0, y0, x1, y1] with y up. */
  bbox: [number, number, number, number];
  page: number;
  valueType: "text" | "number" | "date" | "bool" | "choice" | "signature";
  maxlen?: number | null;
  segmented?: boolean;
  readOnly?: boolean;
  multiline?: boolean;
  options?: string[] | null;
  radioOptions?: Array<{
    value: string;
    label?: string | null;
    bbox: [number, number, number, number];
  }> | null;
}

export interface SynthesizeResult {
  written: SynthField[];
  skipped: Array<{ field: SynthField; reason: string }>;
}

export class SynthesisRefused extends Error {}

/** Does this document still own LIVE form fields? Presence of /AcroForm is not the test —
 * flattening commonly leaves an empty shell with orphaned /Fields. Count real widgets. */
export function hasLiveWidgets(doc: PdfDocument): boolean {
  const pages = doc.pages();
  for (let i = 0; i < pages.length; i++) {
    const annots = doc.array(pages[i]!.get(N.Annots));
    if (!annots) continue;
    for (const a of annots) {
      const w = doc.dict(a);
      if (w && doc.resolve(w.get(N.Subtype)) === N.Widget) return true;
    }
  }
  return false;
}

/** Lazily-allocated shared resources. Allocating one Helvetica and one ZapfDingbats for the whole
 * document matters: canopy's s6 spike found mupdf emitting a duplicate font per button widget. */
class Shared {
  private helv = -1;
  private zadb = -1;
  constructor(private readonly doc: PdfDocument) {}

  private font(base: Name, encoded: boolean): number {
    const f = new PdfDict();
    f.set(N.Type, nFontRes);
    f.set(N.Subtype, nType1);
    f.set(nBaseFont, base);
    if (encoded) f.set(nEncodingName, nWinAnsi);
    return this.doc.alloc(f);
  }

  helvRef(): PdfValue {
    if (this.helv < 0) this.helv = this.font(nHelvetica, true);
    return refOf(this.helv, 0);
  }
  zadbRef(): PdfValue {
    if (this.zadb < 0) this.zadb = this.font(nZapfDingbats, false);
    return refOf(this.zadb, 0);
  }
}

/** An /AP dictionary with an on-state and an /Off state.
 *
 * A text field gets its appearance generated when a value is set, but a button has no text to lay
 * out — without an explicit /AP it renders as nothing even though /V says it is on. */
function buttonAppearance(
  doc: PdfDocument,
  shared: Shared,
  w: number,
  h: number,
  onState: string,
  glyph: string,
): PdfDict {
  const mk = (content: string): PdfValue => {
    const s = new PdfStream();
    s.set(N.Type, nXObject);
    s.set(N.Subtype, nFormName);
    s.set(nBBox, [0, 0, w, h]);
    const fonts = new PdfDict();
    fonts.set(nZaDb, shared.zadbRef());
    const res = new PdfDict();
    res.set(nFontRes, fonts);
    s.set(N.Resources, res);
    s.rawOverride = Uint8Array.from(content, (c) => c.charCodeAt(0) & 0xff);
    return refOf(doc.alloc(s), 0);
  };

  const size = Math.max(1, Math.min(w, h) * 0.8);
  // ZapfDingbats check and circle are both about 0.79em wide; centre on that.
  const tx = (w - size * 0.79) / 2;
  const ty = (h - size * 0.7) / 2;
  const on = new ContentBuilder()
    .save()
    .beginText()
    .font(nZaDb, size)
    .gray(0)
    .moveText(tx, ty)
    .show(glyph)
    .endText()
    .restore()
    .toString();

  const ap = new PdfDict();
  const states = new PdfDict();
  states.set(nameOf(onState), mk(on));
  states.set(nOff, mk(""));
  ap.set(N.N, states);
  return ap;
}

function rectOf(b: readonly number[]): PdfValue[] {
  return [b[0]!, b[1]!, b[2]!, b[3]!];
}

/** Add widgets to an already-open document. Mutates in place; the caller saves. */
export function synthesizeInto(doc: PdfDocument, fields: SynthField[]): SynthesizeResult {
  if (hasLiveWidgets(doc)) {
    throw new SynthesisRefused("document already has live form fields");
  }

  const written: SynthField[] = [];
  const skipped: Array<{ field: SynthField; reason: string }> = [];
  const shared = new Shared(doc);
  const usedNames = new Set<string>();
  const acroFields: PdfValue[] = [];
  const pages = doc.pages();
  const touchedPages = new Set<number>();

  const addToPage = (pageIndex: number, ref: PdfValue): PdfDict | null => {
    const page = pages[pageIndex];
    if (!page) return null;
    let annots = doc.array(page.get(N.Annots));
    if (!annots) {
      annots = [];
      page.set(N.Annots, annots);
    }
    annots.push(ref);
    doc.touch(page.get(N.Annots)); // the array itself may be the indirect object
    touchedPages.add(pageIndex);
    return page;
  };

  for (const f of fields) {
    const radio = (f.radioOptions ?? []).filter(
      (o) => o.bbox[2] > o.bbox[0] && o.bbox[3] > o.bbox[1],
    );
    if (f.radioOptions?.length && radio.length === 0) {
      skipped.push({ field: f, reason: "radio group has no usable option boxes" });
      continue;
    }
    if (radio.length === 0) {
      if (!f.bbox) {
        skipped.push({ field: f, reason: "no bbox" });
        continue;
      }
      const [rx0, ry0, rx1, ry1] = f.bbox;
      if (!(rx1 > rx0 && ry1 > ry0)) {
        skipped.push({ field: f, reason: "degenerate bbox" });
        continue;
      }
      if (f.valueType === "signature") {
        skipped.push({ field: f, reason: "signature not emitted" });
        continue;
      }
    }
    if (!pages[f.page]) {
      skipped.push({ field: f, reason: `page ${f.page} out of range` });
      continue;
    }

    // /T must be unique within the form; detected schemas can still collide.
    let name = f.key;
    for (let i = 2; usedNames.has(name); i++) name = `${f.key}_${i}`;
    usedNames.add(name);

    // ---- true radio group: parent owns /T and /V, kids own geometry and appearances
    if (radio.length > 0) {
      const parent = new PdfDict();
      parent.set(N.FT, N.Btn);
      parent.set(N.T, str(name));
      if (f.label) parent.set(N.TU, str(f.label));
      let rff = FF_RADIO | FF_NO_TOGGLE_OFF;
      if (f.readOnly) rff |= FF_READONLY;
      parent.set(N.Ff, rff);
      parent.set(N.V, nOff);
      parent.set(N.DA, str(DEFAULT_DA));
      const kids: PdfValue[] = [];
      parent.set(N.Kids, kids);
      const parentNum = doc.alloc(parent);
      const parentRef = refOf(parentNum, 0);

      const seenState = new Set<string>();
      for (const o of radio) {
        let state = optionStateName(o.value);
        for (let i = 2; seenState.has(state); i++) state = `${optionStateName(o.value)}_${i}`;
        seenState.add(state);

        const [ox0, oy0, ox1, oy1] = o.bbox;
        const kid = new PdfDict();
        kid.set(N.Type, nAnnot);
        kid.set(N.Subtype, N.Widget);
        kid.set(N.Parent, parentRef);
        kid.set(N.Rect, rectOf(o.bbox));
        kid.set(N.F, 4); // Print
        kid.set(N.AP, buttonAppearance(doc, shared, ox1 - ox0, oy1 - oy0, state, RADIO_GLYPH));
        kid.set(N.AS, nOff);
        const kidRef = refOf(doc.alloc(kid), 0);
        const page = addToPage(f.page, kidRef);
        if (page) {
          const pn = doc.pageNum(f.page);
          if (pn >= 0) kid.set(nP, refOf(pn, 0));
        }
        kids.push(kidRef);
      }
      doc.update(parentNum, parent);
      acroFields.push(parentRef);
      written.push(f);
      continue;
    }

    // ---- single-widget field
    const [x0, y0, x1, y1] = f.bbox;
    const isChoice = f.valueType === "choice" && !!f.options?.length;
    const ft: Name = f.valueType === "bool" ? N.Btn : isChoice ? N.Ch : N.Tx;

    const d = new PdfDict();
    d.set(N.Type, nAnnot);
    d.set(N.Subtype, N.Widget);
    d.set(N.FT, ft);
    d.set(N.T, str(name));
    if (f.label) d.set(N.TU, str(f.label));
    d.set(N.Rect, rectOf(f.bbox));
    d.set(N.F, 4);
    d.set(N.DA, str(DEFAULT_DA));

    let ff = 0;
    if (f.readOnly) ff |= FF_READONLY;
    if (f.multiline) ff |= FF_MULTILINE;
    if (f.segmented && f.maxlen) ff |= FF_COMB; // comb is meaningless without /MaxLen
    if (ff) d.set(N.Ff, ff);
    if (f.maxlen && f.maxlen > 0) d.set(N.MaxLen, f.maxlen);

    if (isChoice) {
      d.set(
        N.Opt,
        f.options!.map((o) => str(o)),
      );
      d.set(N.Ff, (ff | FF_COMBO) & ~FF_COMB); // dropdown, never comb
      d.set(N.V, str(""));
    } else if (f.valueType === "bool") {
      d.set(N.AP, buttonAppearance(doc, shared, x1 - x0, y1 - y0, "Yes", CHECK_GLYPH));
      d.set(N.AS, nOff);
      d.set(N.V, nOff);
    } else {
      d.set(N.V, str(""));
    }

    const pn = doc.pageNum(f.page);
    if (pn >= 0) d.set(nP, refOf(pn, 0));
    const ref = refOf(doc.alloc(d), 0);
    addToPage(f.page, ref);
    acroFields.push(ref);
    written.push(f);
  }

  // mark mutated pages dirty
  for (const pi of touchedPages) {
    const pn = doc.pageNum(pi);
    if (pn >= 0) doc.update(pn, pages[pi]!);
  }

  // ---- /AcroForm
  const cat = doc.catalog;
  if (cat) {
    let af = doc.dict(cat.get(N.AcroForm));
    let afNum = -1;
    const afRaw = cat.get(N.AcroForm);
    if (af && isRef(afRaw)) afNum = afRaw.num;
    if (!af) af = new PdfDict();

    const existing = doc.array(af.get(N.Fields)) ?? [];
    af.set(N.Fields, [...existing, ...acroFields]);
    af.set(N.DA, str(DEFAULT_DA));
    af.set(nNeedApp, false);

    let dr = doc.dict(af.get(nDR));
    if (!dr) {
      dr = new PdfDict();
      af.set(nDR, dr);
    }
    let drFonts = doc.dict(dr.get(nFontRes));
    if (!drFonts) {
      drFonts = new PdfDict();
      dr.set(nFontRes, drFonts);
    }
    if (!drFonts.has(nHelv)) drFonts.set(nHelv, shared.helvRef());
    if (!drFonts.has(nZaDb)) drFonts.set(nZaDb, shared.zadbRef());

    if (afNum >= 0) doc.update(afNum, af);
    else {
      cat.set(N.AcroForm, refOf(doc.alloc(af), 0));
      const catRef = doc.trailer.get(N.Root);
      if (isRef(catRef)) doc.update(catRef.num, cat);
    }
  }

  return { written, skipped };
}
