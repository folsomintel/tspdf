/** Button and choice field values.
 *
 * Text fields carry their value as a string; buttons do not. A checkbox or radio kid is "on" when
 * its /AS names the on-state in its own /AP /N dictionary — the state name is per-widget and is
 * whatever the producer chose ("Yes", "1", "On", "Choice_3"). The field's /V holds the same name.
 *
 * Radio groups are the awkward case: every kid shares one /T, so there is no per-option field to
 * address. Selection is by on-state name across the kids, which is exactly what
 * canopy-ts/src/fill/fill.ts:95 documents mupdf's toggle() as being unable to express. */
import { N, nameOf, type Name } from "../core/names.ts";
import { pdfText, isDict, isNum, isString, type PdfDict, type PdfValue } from "../core/objects.ts";
import { setButtonAppearance, hasAppearanceState } from "./appearance.ts";
import type { PdfDocument } from "../doc/doc.ts";

const nOff = /* @__PURE__ */ nameOf("Off");
const nI = /* @__PURE__ */ nameOf("I");

export const FF_READONLY = 1 << 0;
export const FF_RADIO = 1 << 15;
export const FF_PUSHBUTTON = 1 << 16;
export const FF_COMBO = 1 << 17;
export const FF_MULTILINE = 1 << 12;
export const FF_COMB = 1 << 24;
export const FF_NO_TOGGLE_OFF = 1 << 14;

/** A PDF Name usable as an /AP on-state. Option values are free text; names are not.
 * Mirrors canopy's optionStateName so synthesized forms stay interchangeable. */
export function optionStateName(value: string): string {
  const s = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "On";
}

/** The widget's on-state: the single key of /AP /N that is not /Off. */
export function onStateOf(doc: PdfDocument, widget: PdfDict): string | null {
  const ap = doc.dict(widget.get(N.AP));
  const n = ap ? doc.resolve(ap.get(N.N)) : undefined;
  if (!isDict(n)) return null;
  for (const k of n.keys()) if (k !== nOff) return k.text;
  return null;
}

export function isOnValue(v: PdfValue | undefined): boolean {
  if (v === undefined || v === null) return false;
  const t = v && typeof v === "object" && "text" in v ? v.text : isString(v) ? v.text : String(v);
  return t !== "Off" && t !== "" && t !== "0";
}

export interface SetResult {
  ok: boolean;
  reason?: string;
  /** The value actually stored, which is not always the value requested — /MaxLen truncates, and
   * a button stores its on-state name rather than the boolean you passed. Callers verifying a
   * write must compare against this, not against their input. */
  written?: string;
}

/** Check or clear a checkbox. Every widget of the field moves together — a checkbox with several
 * on-page appearances is one value. */
export function setCheckbox(
  doc: PdfDocument,
  field: PdfDict,
  fieldNum: number,
  widgets: Array<{ num: number; dict: PdfDict }>,
  on: boolean,
): SetResult {
  let state: Name = nOff;
  if (on) {
    let s = widgets.map((w) => onStateOf(doc, w.dict)).find((x) => x !== null) ?? null;
    if (!s) {
      // No /AP at all — the normal shape for an unfilled government form. Generate one rather
      // than refusing, otherwise checking the box changes /V and renders nothing.
      s = "Yes";
      for (const w of widgets) setButtonAppearance(doc, w.dict, s, "checkbox");
    }
    state = nameOf(s);
  }
  // A widget may know its on-state but still lack the artwork for it.
  if (on) {
    for (const w of widgets) {
      if (!hasAppearanceState(doc, w.dict, state.text)) {
        setButtonAppearance(doc, w.dict, state.text, "checkbox");
      }
    }
  }
  field.set(N.V, state);
  doc.update(fieldNum, field);
  for (const w of widgets) {
    w.dict.set(N.AS, state);
    doc.update(w.num, w.dict);
  }
  return { ok: true, written: state.text };
}

/** Select one option of a radio group by its value. */
export function setRadio(
  doc: PdfDocument,
  field: PdfDict,
  fieldNum: number,
  widgets: Array<{ num: number; dict: PdfDict }>,
  value: string,
): SetResult {
  const want = optionStateName(value);
  let states = widgets.map((w) => onStateOf(doc, w.dict));
  // A radio group with no artwork: give each kid its own on-state so the options stay distinct.
  if (states.every((s) => s === null) && widgets.length > 0) {
    states = widgets.map((_, i) => `Choice${i + 1}`);
    widgets.forEach((w, i) => setButtonAppearance(doc, w.dict, states[i]!, "radio"));
  }
  const chosen = states.findIndex((s) => s === want);
  if (chosen < 0) {
    const have = states.filter((s): s is string => s !== null).join(", ") || "none";
    return { ok: false, reason: `"${value}" is not an option (have: ${have})` };
  }
  field.set(N.V, nameOf(states[chosen]!));
  doc.update(fieldNum, field);
  widgets.forEach((w, i) => {
    const st = states[i]!;
    if (i === chosen && !hasAppearanceState(doc, w.dict, st)) {
      setButtonAppearance(doc, w.dict, st, "radio");
    }
    w.dict.set(N.AS, i === chosen ? nameOf(st) : nOff);
    doc.update(w.num, w.dict);
  });
  return { ok: true, written: states[chosen]! };
}

/** Set a choice (/Ch) field. Validated against /Opt when the field declares options. */
export function setChoice(
  doc: PdfDocument,
  field: PdfDict,
  fieldNum: number,
  value: string,
): SetResult {
  const opt = doc.array(doc.inherited(field, N.Opt));
  if (opt && opt.length) {
    // One entry per option, each holding every spelling that option accepts. Flattening these into
    // a single list made /I an index into the flattened list rather than into /Opt, so any
    // [export, display] pair produced an index roughly twice the correct one.
    const accepted: string[][] = [];
    for (const e of opt) {
      const r = doc.resolve(e);
      const forms: string[] = [];
      if (isString(r)) forms.push(r.text);
      else if (Array.isArray(r)) {
        // [export, display] — either spelling is acceptable input
        const ex = doc.resolve(r[0]);
        const di = doc.resolve(r[1]);
        if (isString(ex)) forms.push(ex.text);
        if (isString(di)) forms.push(di.text);
      }
      accepted.push(forms);
    }
    const idx = accepted.findIndex((forms) => forms.includes(value));
    if (accepted.some((f) => f.length) && idx < 0) {
      return { ok: false, reason: `"${value}" is not an option (${opt.length} available)` };
    }
    if (idx >= 0) field.set(nI, [idx]);
  }
  // pdfText, not a low-byte truncation: `Uint8Array.from(value, c => c.charCodeAt(0) & 0xff)`
  // turned "東京" into "q¬". pdfText emits UTF-16BE with a BOM when the text needs it.
  field.set(N.V, pdfText(value));
  doc.update(fieldNum, field);
  return { ok: true, written: value };
}

/** Field kind, resolved through the field tree and flags. */
export type FieldKind =
  | "text"
  | "checkbox"
  | "radio"
  | "pushbutton"
  | "choice"
  | "signature"
  | "unknown";

export function fieldKind(doc: PdfDocument, field: PdfDict): FieldKind {
  const ft = doc.resolve(doc.inherited(field, N.FT));
  const ff = doc.numberOf(doc.inherited(field, N.Ff), 0);
  if (ft === N.Btn) {
    if (ff & FF_PUSHBUTTON) return "pushbutton";
    return ff & FF_RADIO ? "radio" : "checkbox";
  }
  if (ft === N.Ch) return "choice";
  if (ft === N.Tx) return "text";
  if (ft === N.Sig) return "signature";
  return "unknown";
}

export function isReadOnly(doc: PdfDocument, field: PdfDict): boolean {
  return (doc.numberOf(doc.inherited(field, N.Ff), 0) & FF_READONLY) !== 0;
}

export function maxLenOf(doc: PdfDocument, field: PdfDict): number {
  const v = doc.resolve(doc.inherited(field, N.MaxLen));
  return isNum(v) ? v : 0;
}
