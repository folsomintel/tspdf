/** A single form field, addressed by its qualified name.
 *
 * The helpers this wraps — `fieldKind`, `isReadOnly`, `maxLenOf`, `setCheckbox`, `setRadio`,
 * `setChoice` — all took a raw `PdfDict` plus an object number plus the widget array, which meant
 * calling them required holding pieces of the object model that no caller should have to know
 * about. That is why `PdfDict` and friends were exported at the top level at all. Binding the
 * field's identity once removes the need. */
import { N } from "../core/names.ts";
import { isString, isName, type PdfValue } from "../core/objects.ts";
import type { PdfDocument } from "../doc/doc.ts";
import type { Form, FieldEntry } from "./form.ts";
import { fieldKind, isReadOnly, maxLenOf, type FieldKind, type SetResult } from "./widgets.ts";

export class Field {
  constructor(
    readonly form: Form,
    readonly name: string,
    private readonly entry: FieldEntry,
  ) {}

  private get doc(): PdfDocument {
    return this.form.doc;
  }

  /** `"text" | "checkbox" | "radio" | "choice" | "signature" | "button" | "unknown"`. */
  get kind(): FieldKind {
    return fieldKind(this.doc, this.entry.dict);
  }

  get readOnly(): boolean {
    return isReadOnly(this.doc, this.entry.dict);
  }

  /** `/MaxLen`, or 0 when the field declares none. Text fields only. */
  get maxLen(): number {
    return maxLenOf(this.doc, this.entry.dict);
  }

  /** `/Opt` choices, empty for field kinds that have none. */
  get options(): string[] {
    const opt = this.doc.array(this.doc.inherited(this.entry.dict, N.Opt));
    if (!opt) return [];
    const out: string[] = [];
    for (const o of opt) {
      const s = this.doc.str(o);
      if (s) {
        out.push(s.text);
        continue;
      }
      // A /Opt entry may be [exportValue, displayValue]; the display value is what a user picks.
      const pair = this.doc.array(o);
      const disp = pair && pair.length > 1 ? this.doc.str(pair[1]) : null;
      if (disp) out.push(disp.text);
    }
    return out;
  }

  /** The current `/V`, as text. `null` when unset. Checkboxes and radios report their state name
   * (`"Off"` when clear), which is what the PDF actually stores. */
  get value(): string | null {
    const v: PdfValue | undefined = this.doc.resolve(this.doc.inherited(this.entry.dict, N.V));
    if (isString(v)) return v.text;
    if (isName(v)) return v.text;
    return null;
  }

  /** Assign a value, choosing the right encoding for the field kind. Returns what changed, so a
   * caller can tell a no-op from a truncation — which is why this is a method and not a setter on
   * `value`: an assignment cannot return a result, nor accept `allowRestricted`/`truncate`/`force`,
   * nor plausibly throw `PermissionDenied`. */
  setValue(
    v: string | number | boolean | null | undefined,
    opts: {
      appearance?: boolean;
      truncate?: boolean;
      force?: boolean;
      allowRestricted?: boolean;
    } = {},
  ): SetResult {
    return this.form.set(this.name, v, opts);
  }

  /** How many on-page appearances this field has. Usually one. */
  get widgetCount(): number {
    return this.entry.widgets.length;
  }
}
