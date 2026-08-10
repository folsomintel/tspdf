/** A live form handle.
 *
 * This is the API-shape half of the argument. A stateless `fill(bytes, values) -> bytes` must
 * re-instantiate an engine, re-parse the document, re-walk every widget and re-serialise on every
 * call, so it costs the same whether you set 1 value or 200. Here the document is opened once and
 * `set()` touches exactly one object, so cost tracks the work requested rather
 * than the size of the file. */
import { N } from "../core/names.ts";
import {
  pdfText,
  isRef,
  isString,
  type PdfDict,
  type PdfValue,
  type Ref,
} from "../core/objects.ts";
import { PdfDocument } from "../doc/doc.ts";
import { saveIncremental, type SaveResult, type SaveOptions } from "../write/save.ts";
import { setTextAppearance } from "./appearance.ts";
import {
  setCheckbox,
  setRadio,
  setChoice,
  fieldKind,
  isReadOnly,
  maxLenOf,
  type FieldKind,
  type SetResult,
} from "./widgets.ts";
import { flatten, type FlattenResult } from "./flatten.ts";
import { PermissionDenied } from "../core/errors.ts";
import { synthesizeInto, type SynthField, type SynthesizeResult } from "./synthesize.ts";
import { Field } from "./field.ts";

export { SynthesisRefused } from "./synthesize.ts";
export type { SynthField, SynthesizeResult, FlattenResult, FieldKind, SetResult, SaveOptions };

export interface FieldEntry {
  /** Object number of the terminal field dict — the thing /V lives on. */
  num: number;
  dict: PdfDict;
  fieldType: string | null;
  /** The widget annotations that render this field. Usually one, and usually the field dict
   * itself (widget and field merged); split when a field has several on-page appearances. */
  widgets: Array<{ num: number; dict: PdfDict }>;
}

function asRef(v: PdfValue | undefined): Ref | null {
  return isRef(v) ? v : null;
}

export class Form {
  /** A field by qualified name, or `undefined` when the document has none such. */
  field(name: string): Field | undefined {
    const e = this.get(name);
    return e ? new Field(this, name, e) : undefined;
  }

  /** Every field, as facades. */
  allFields(): Field[] {
    return [...this.fields()].map(([name, e]) => new Field(this, name, e));
  }

  private index: Map<string, FieldEntry> | null = null;

  constructor(readonly doc: PdfDocument) {}

  static open(bytes: Uint8Array, opts: Parameters<typeof PdfDocument.open>[1] = {}): Form {
    return new Form(PdfDocument.open(bytes, opts));
  }

  /** Built once, on first use — walking the field tree is the only O(fields) step in a fill. */
  private fields(): Map<string, FieldEntry> {
    if (this.index) return this.index;
    const doc = this.doc;
    const map = new Map<string, FieldEntry>();
    const af = doc.acroForm;
    const roots = af ? doc.array(af.get(N.Fields)) : null;

    const walk = (ref: PdfValue, prefix: string, depth: number): void => {
      if (depth > 32) return;
      const r = asRef(ref);
      const d = doc.dict(ref);
      if (!d) return;
      const t = doc.resolve(d.get(N.T));
      const name = isString(t) ? (prefix ? prefix + "." + t.text : t.text) : prefix;

      const kids = doc.array(d.get(N.Kids));
      // A node with /Kids that are themselves fields is intermediate; kids that are pure widgets
      // (no /T) leave this node terminal.
      const kidFields = kids?.filter((k) => {
        const kd = doc.dict(k);
        return kd ? kd.has(N.T) : false;
      });
      if (kidFields && kidFields.length > 0) {
        for (const k of kidFields) walk(k, name, depth + 1);
        return;
      }
      if (!name) return;
      const ftRawValue = doc.inherited(d, N.FT);
      const ftName = doc.name(ftRawValue) ?? doc.str(ftRawValue);

      // Widgets: kids without /T are pure annotations belonging to this field. With no such kids
      // the field dict is itself the widget (the merged form, which is by far the common case).
      const widgets: Array<{ num: number; dict: PdfDict }> = [];
      if (kids) {
        for (const k of kids) {
          const kd = doc.dict(k);
          const kr = asRef(k);
          if (kd && !kd.has(N.T) && kr) widgets.push({ num: kr.num, dict: kd });
        }
      }
      if (widgets.length === 0 && r && d.has(N.Rect)) widgets.push({ num: r.num, dict: d });

      map.set(name, {
        num: r ? r.num : -1,
        dict: d,
        fieldType: ftName ? "/" + ftName.text : null,
        widgets,
      });
    };

    if (roots) for (const f of roots) walk(f, "", 0);
    return (this.index = map);
  }

  fieldNames(): string[] {
    return [...this.fields().keys()];
  }

  get(name: string): FieldEntry | undefined {
    return this.fields().get(name);
  }

  /** Set a text field's value.
   *
   * With `appearance: false` this is one dict write plus one dirty mark, and the field stays blank
   * until a viewer honours /NeedAppearances — which pdfium's renderer does not, so a pdfium-based
   * render path would show nothing. With `appearance: true` (the default) we also build the /AP /N Form
   * XObject, which costs one extra object per widget and makes the value visible everywhere. */
  setText(
    name: string,
    value: string,
    opts: { appearance?: boolean; allowRestricted?: boolean; force?: boolean } = {},
  ): boolean {
    // setText is a public entry point in its own right, so the permission check lives here too —
    // enforcing only in set() would leave the obvious bypass wide open.
    if (!this.doc.permissions.fillForms && !opts.allowRestricted) {
      throw new PermissionDenied("filling form fields", this.doc.permissions);
    }
    const e = this.fields().get(name);
    if (!e || e.num < 0) return false;
    // set() refuses read-only fields; setText is an equally public entry point, so leaving the
    // check out of it made it a bypass rather than a shortcut.
    if (isReadOnly(this.doc, e.dict) && !opts.force) return false;
    e.dict.set(N.V, pdfText(value));
    this.doc.update(e.num, e.dict);

    if (opts.appearance !== false) {
      for (const w of e.widgets) {
        if (setTextAppearance(this.doc, w.dict, e.dict, value) !== null) {
          this.doc.update(w.num, w.dict);
        }
      }
    }
    return true;
  }

  /** Kind of a field, resolved through the field tree and its flags. */
  kindOf(name: string): FieldKind {
    const e = this.fields().get(name);
    return e ? fieldKind(this.doc, e.dict) : "unknown";
  }

  /** Set any field by value, dispatching on its kind — one entry point taking
   * `string | number | boolean`, for callers that do not want to know the field's type. */
  set(
    name: string,
    raw: string | number | boolean | null | undefined,
    opts: {
      appearance?: boolean;
      truncate?: boolean;
      force?: boolean;
      allowRestricted?: boolean;
    } = {},
  ): SetResult {
    if (!this.doc.permissions.fillForms && !opts.allowRestricted) {
      throw new PermissionDenied("filling form fields", this.doc.permissions);
    }
    const e = this.fields().get(name);
    if (!e || e.num < 0) return { ok: false, reason: "unknown field" };
    if (raw === undefined) return { ok: false, reason: "no value" };
    if (isReadOnly(this.doc, e.dict) && !opts.force) {
      return { ok: false, reason: "read-only (pass force to override)" };
    }

    const kind = fieldKind(this.doc, e.dict);
    const text = raw === null ? "" : typeof raw === "string" ? raw : String(raw);

    switch (kind) {
      case "pushbutton":
        return { ok: false, reason: "push button has no value" };
      case "signature":
        return { ok: false, reason: "signature not settable" };
      case "checkbox": {
        const on =
          typeof raw === "boolean"
            ? raw
            : !(text === "" || text === "0" || text === "Off" || text === "false");
        return setCheckbox(this.doc, e.dict, e.num, e.widgets, on);
      }
      case "radio":
        return setRadio(this.doc, e.dict, e.num, e.widgets, text);
      case "choice": {
        const r = setChoice(this.doc, e.dict, e.num, text);
        if (r.ok && opts.appearance !== false) this.regenerate(e, text);
        return r;
      }
      default: {
        const max = maxLenOf(this.doc, e.dict);
        let value = text;
        if (max > 0 && value.length > max) {
          if (!opts.truncate)
            return { ok: false, reason: `value is ${value.length} chars, /MaxLen is ${max}` };
          value = value.slice(0, max);
        }
        return this.setText(name, value, opts)
          ? { ok: true, written: value }
          : { ok: false, reason: "write failed" };
      }
    }
  }

  private regenerate(e: FieldEntry, value: string): void {
    for (const w of e.widgets) {
      if (setTextAppearance(this.doc, w.dict, e.dict, value) !== null)
        this.doc.update(w.num, w.dict);
    }
  }

  /** Bake widget appearances into page content and drop the form. */
  flatten(opts: { keepOtherAnnots?: boolean; allowRestricted?: boolean } = {}): FlattenResult {
    // Flattening rewrites page content, which is /P bit 4 (modify) — a stronger permission than
    // filling. Every USCIS form in the corpus permits filling and forbids this.
    if (!this.doc.permissions.modify && !opts.allowRestricted) {
      throw new PermissionDenied("flattening (modifies page content)", this.doc.permissions);
    }
    this.index = null; // the field tree is gone afterwards
    return flatten(this.doc, opts);
  }

  /** Author widgets into a flat document. Throws SynthesisRefused if it already has live fields. */
  synthesize(fields: SynthField[], opts: { allowRestricted?: boolean } = {}): SynthesizeResult {
    if (!this.doc.permissions.modify && !opts.allowRestricted) {
      throw new PermissionDenied("adding form fields", this.doc.permissions);
    }
    const r = synthesizeInto(this.doc, fields);
    this.index = null; // new fields exist; rebuild on next access
    return r;
  }

  /** Ask viewers to regenerate appearances, since setText does not build them. */
  setNeedAppearances(): void {
    const af = this.doc.acroForm;
    if (!af) return;
    const ref = asRef(this.doc.catalog?.get(N.AcroForm));
    af.set(N.NeedAppearances, true);
    if (ref) this.doc.update(ref.num, af);
  }

  save(opts: SaveOptions = {}): SaveResult {
    return saveIncremental(this.doc, opts);
  }
}
