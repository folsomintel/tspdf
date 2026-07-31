/** tspdf — public API.
 *
 * The shape is an object model: `PdfDocument` → `Page`, and `Form` → `Field`. Nearly everything
 * here is also available as a free function taking `(doc, …)`, because the facades are thin
 * delegations rather than a separate implementation — use whichever reads better at the call site.
 *
 * One build for every platform. Nothing in this graph imports `node:` anything, so a bundler has
 * nothing to polyfill and there is no second target to keep in sync.
 *
 * The raw object model (`PdfDict`, the type guards, `N`) lives in `@folsom/tspdf/lowlevel`; its
 * *types* are re-exported below so signatures stay nameable without that import. Anything reached
 * by deep-importing `@folsom/tspdf/src/…` is internal and may change without notice.
 *
 *   `PdfDocument.open(bytes)`  — synchronous, every platform
 *   `PdfDocument.load(bytes)`  — asynchronous, pre-warms streams up front
 */

// ---- the object model ---------------------------------------------------------------------------
export { PdfDocument, type DocStats } from "./doc/doc.ts";
export { Page } from "./doc/page.ts";
export { Form, type FieldEntry } from "./form/form.ts";
export { Field } from "./form/field.ts";

/** Value types, for naming what the facade hands back. The runtime constructors and type guards
 * are in `@folsom/tspdf/lowlevel`. */
export type { PdfValue, PdfDict, PdfStream, PdfString, Ref } from "./core/objects.ts";
export type { Name } from "./core/names.ts";

// ---- forms --------------------------------------------------------------------------------------
export { widgets, allWidgets, isAcroForm, type ProtoWidget } from "./form/acroform.ts";
export { type FieldKind, type SetResult } from "./form/widgets.ts";
export { flatten, type FlattenResult } from "./form/flatten.ts";
export {
  synthesizeInto,
  SynthesisRefused,
  hasLiveWidgets,
  type SynthField,
  type SynthesizeResult,
} from "./form/synthesize.ts";

// ---- writing ------------------------------------------------------------------------------------
export { saveIncremental, type SaveResult, type SaveOptions } from "./write/save.ts";
export {
  createDocument,
  addPage,
  removePage,
  movePage,
  copyPages,
  mergeDocuments,
  splitDocument,
  type AddPageOptions,
} from "./write/assemble.ts";

// ---- text ---------------------------------------------------------------------------------------
export {
  getPageText,
  searchPage,
  searchDocument,
  type SearchHit,
  type SearchOptions,
} from "./text/search.ts";
export { extractGlyphs, type TextGlyph } from "./text/content.ts";

// ---- document information -----------------------------------------------------------------------
export {
  getInfo,
  setInfo,
  getXmpMetadata,
  parsePdfDate,
  formatPdfDate,
  type DocumentInfo,
} from "./doc/metadata.ts";
export { getOutline, type OutlineItem } from "./doc/outline.ts";
export { getPageLabels, getPageLabel } from "./doc/page-labels.ts";
export { getAttachments, addAttachment, type Attachment } from "./doc/attachments.ts";

// ---- page geometry ------------------------------------------------------------------------------
export {
  getBox,
  setBox,
  getRotation,
  setRotation,
  setSize,
  LETTER,
  type BoxName,
  type Rect,
} from "./doc/page-geom.ts";

// ---- limits and failures ------------------------------------------------------------------------
export { TimeoutError } from "./core/deadline.ts";
export { PermissionDenied } from "./core/errors.ts";
export { DecodeLimitExceeded, MAX_DECODED_BYTES } from "./codec/inflate.ts";
export { type Permissions, ALL_PERMISSIONS } from "./core/permissions.ts";
