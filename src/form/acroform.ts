/** AcroForm reading — the canopy workload, in pure TS.
 *
 * The output shape deliberately mirrors canopy-ts's `RawWidget` so test/diff.ts can compare this
 * against pdfium field-for-field. pdfium is the oracle here, exactly as it already is inside
 * canopy: this code is only correct insofar as it agrees with it. */
import { N, nameOf, type Name } from "../core/names.ts";

/** /AA calculate action key. Not in the shared table since only forms use it. */
const nameC = /* @__PURE__ */ nameOf("C");
import {
  isString,
  isStream,
  isNum,
  isArray,
  type PdfDict,
  type PdfValue,
} from "../core/objects.ts";
import type { PdfDocument } from "../doc/doc.ts";

export interface ProtoWidget {
  fieldName: string;
  alternateName: string;
  fieldType: string | null; // '/Tx' | '/Btn' | '/Ch' | '/Sig' | null
  flags: number;
  rect: [number, number, number, number];
  maxLen: number | null;
  options: string[];
  js: { format: string; validate: string; calculate: string };
}

/** Fully-qualified field name: every /T from the root of the field tree down, joined by '.'.
 * A widget merged into its field carries /T itself; a widget that is a kid inherits the chain. */
function fullName(doc: PdfDocument, widget: PdfDict): string {
  const parts: string[] = [];
  let d: PdfDict | null = widget;
  for (let hops = 0; d && hops < 64; hops++) {
    const t = doc.resolve(d.get(N.T));
    if (isString(t)) parts.push(t.text);
    d = doc.dict(d.get(N.Parent));
  }
  if (parts.length === 0) return "";
  let s = parts[parts.length - 1]!;
  for (let i = parts.length - 2; i >= 0; i--) s += "." + parts[i]!;
  return s;
}

const FT_MAP = new Map<Name, string>([
  [N.Tx, "/Tx"],
  [N.Btn, "/Btn"],
  [N.Ch, "/Ch"],
  [N.Sig, "/Sig"],
]);

function jsOf(doc: PdfDocument, aa: PdfDict | null, key: Name): string {
  if (!aa) return "";
  const action = doc.dict(aa.get(key));
  if (!action) return "";
  const js = doc.resolve(action.get(N.JS));
  if (isString(js)) return js.text;
  if (isStream(js)) {
    const b = doc.streamData(js);
    let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
    return s;
  }
  return "";
}

/** /Opt entries are either a display string or an [export, display] pair. pdfium's
 * FPDFAnnot_GetOptionLabel returns the display form, so we do too. */
function optionsOf(doc: PdfDocument, raw: PdfValue | undefined): string[] {
  const arr = doc.array(raw);
  if (!arr) return [];
  const out: string[] = [];
  for (const e of arr) {
    const r = doc.resolve(e);
    if (isString(r)) {
      out.push(r.text);
      continue;
    }
    if (isArray(r)) {
      const display = doc.resolve(r[1]) ?? doc.resolve(r[0]);
      out.push(isString(display) ? display.text : "");
      continue;
    }
    out.push("");
  }
  return out;
}

/** Every dictionary reachable from /AcroForm /Fields.
 *
 * A Widget annotation is only a *form field* if the interactive form owns it. pdfium builds its
 * field list by walking /AcroForm /Fields, so a stray widget sitting in /Annots with no route back
 * to the form reports no field name and is invisible to it. Matching that is not pedantry: without
 * this check we report fields on documents that have no form at all. */
const fieldSetCache = new WeakMap<PdfDocument, Set<PdfDict> | null>();

function acroFieldSet(doc: PdfDocument): Set<PdfDict> | null {
  const hit = fieldSetCache.get(doc);
  if (hit !== undefined) return hit;

  const af = doc.acroForm;
  const roots = af ? doc.array(af.get(N.Fields)) : null;
  let set: Set<PdfDict> | null = null;
  if (roots && roots.length) {
    set = new Set<PdfDict>();
    const walk = (ref: PdfValue, depth: number): void => {
      const d = doc.dict(ref);
      if (!d || depth > 32 || set!.has(d)) return;
      set!.add(d);
      const kids = doc.array(d.get(N.Kids));
      if (kids) for (const k of kids) walk(k, depth + 1);
    };
    for (const f of roots) walk(f, 0);
  }
  fieldSetCache.set(doc, set);
  return set;
}

/** Is this widget part of the interactive form?
 *
 * Reachable downward from /Fields via /Kids is the well-formed case. But files exist where a radio
 * group's kids point *up* to a parent that does not list them in /Kids — the tree is inconsistent
 * in one direction only. pdfium associates those widgets with their field anyway, and dropping
 * them loses every option of the group. So: owned if /Fields reaches it, or if walking /Parent
 * reaches something /Fields owns.
 *
 * A genuinely stray widget — no /Parent route into the form — is still excluded, which is the
 * case this check exists for. */
function ownedByForm(doc: PdfDocument, owned: Set<PdfDict>, w: PdfDict): boolean {
  if (owned.has(w)) return true;
  let d: PdfDict | null = doc.dict(w.get(N.Parent));
  for (let hops = 0; d && hops < 64; hops++) {
    if (owned.has(d)) return true;
    d = doc.dict(d.get(N.Parent));
  }
  return false;
}

/** Widget annotations of page `i`, in /Annots order — the tab/reading order canopy's oracle
 * contract depends on. */
export function widgets(doc: PdfDocument, pageIndex: number): ProtoWidget[] {
  const page = doc.pages()[pageIndex];
  if (!page) return [];
  const annots = doc.array(page.get(N.Annots));
  if (!annots) return [];
  const owned = acroFieldSet(doc);
  if (!owned) return []; // no interactive form: no form fields, whatever /Annots contains

  const out: ProtoWidget[] = [];
  for (const a of annots) {
    const w = doc.dict(a);
    if (!w) continue;
    if (doc.resolve(w.get(N.Subtype)) !== N.Widget) continue;
    if (!ownedByForm(doc, owned, w)) continue; // widget is not part of the form

    const fieldName = fullName(doc, w);
    if (!fieldName) continue; // pdfium drops nameless widgets; match that

    const ftRaw = doc.name(doc.inherited(w, N.FT));
    const fieldType = ftRaw ? (FT_MAP.get(ftRaw) ?? null) : null;

    const rect: [number, number, number, number] = doc.rect(w.get(N.Rect)) ?? [0, 0, 0, 0];

    // /MaxLen from the widget's OWN dict — pdfium reads it via the generic annotation number
    // getter, which does not walk the field tree.
    const ownMax = doc.resolve(w.get(N.MaxLen));
    const maxLen = isNum(ownMax) && ownMax > 0 ? Math.trunc(ownMax) : null;

    const tu = doc.resolve(doc.inherited(w, N.TU));
    const aa = doc.dict(doc.inherited(w, N.AA));

    out.push({
      fieldName,
      alternateName: isString(tu) ? tu.text : "",
      fieldType,
      flags: doc.numberOf(doc.inherited(w, N.Ff), 0),
      rect,
      maxLen,
      options: optionsOf(doc, doc.inherited(w, N.Opt)),
      js: {
        format: jsOf(doc, aa, N.F),
        validate: jsOf(doc, aa, N.V),
        calculate: jsOf(doc, aa, nameC),
      },
    });
  }
  return out;
}

/** Every widget in the document, page by page. */
export function allWidgets(doc: PdfDocument): ProtoWidget[][] {
  const n = doc.pageCount;
  const out: ProtoWidget[][] = [];
  for (let i = 0; i < n; i++) out.push(widgets(doc, i));
  return out;
}

export function isAcroForm(doc: PdfDocument): boolean {
  const af = doc.acroForm;
  if (!af) return false;
  const fields = doc.array(af.get(N.Fields));
  return !!fields && fields.length > 0;
}
