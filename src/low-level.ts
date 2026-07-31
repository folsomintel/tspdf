/** `@folsom/tspdf/lowlevel` — the raw object model and the helpers that speak it.
 *
 * Nothing here is needed to read, fill, flatten, assemble or extract text; the facade on
 * `PdfDocument`, `Page`, `Form` and `Field` covers all of that without a `PdfDict` in sight. This
 * entry point exists for the cases the facade does not reach: walking an unusual dictionary,
 * writing a value the writer has no typed API for, or building on the parser directly.
 *
 * The types themselves (`PdfDict`, `PdfValue`, …) are also re-exported from the package root as
 * *types*, so a signature mentioning them stays nameable without importing this module. */

// ---- object model -------------------------------------------------------------------------------
export {
  PdfDict,
  PdfStream,
  PdfString,
  Ref,
  refOf,
  pdfText,
  isDict,
  isStream,
  isString,
  isRef,
  isArray,
  isNum,
  isName,
  type PdfValue,
} from "./core/objects.ts";
export { Name, nameOf, N } from "./core/names.ts";

// ---- limits -------------------------------------------------------------------------------------
export { Deadline } from "./core/deadline.ts";

// ---- field plumbing -----------------------------------------------------------------------------
// Superseded by `Field` for ordinary use; these take a raw field dict and its widget array.
export {
  setCheckbox,
  setRadio,
  setChoice,
  isOnValue,
  onStateOf,
  optionStateName,
  fieldKind,
  isReadOnly,
  maxLenOf,
} from "./form/widgets.ts";

// ---- text internals -----------------------------------------------------------------------------
export { GlyphPage, type GlyphSource } from "./text/page-text.ts";
export { loadFont, Font, type Glyph } from "./text/font.ts";
export { searchGlyphs } from "./text/search.ts";

// ---- document internals -------------------------------------------------------------------------
export { destToPage } from "./doc/outline.ts";
export { Grafter } from "./write/assemble.ts";
