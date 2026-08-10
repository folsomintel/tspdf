/** Flatten: bake widget appearances into page content and drop the form.
 *
 * The appearance stream is already a Form XObject, so flattening is not rasterisation — it is
 * placing that XObject on the page with the transform PDF 32000-1 12.5.5 prescribes (map the
 * /Matrix-transformed /BBox onto the annotation /Rect) and then removing the annotation.
 *
 * Existing content streams are never rewritten. We wrap them in a `q`/`Q` pair contributed by two
 * new streams, so the page's own content is untouched and the save stays append-only — the whole
 * point of the writer. */
import { N, nameOf, type Name } from "../core/names.ts";
import { setTextAppearance } from "./appearance.ts";
import { fieldKind } from "./widgets.ts";
import { ContentBuilder } from "../core/content-ops.ts";
import {
  PdfDict,
  PdfStream,
  refOf,
  isDict,
  isName,
  isStream,
  isRef,
  isString,
  isArray,
  type PdfValue,
} from "../core/objects.ts";
import type { PdfDocument } from "../doc/doc.ts";

const nXObject = /* @__PURE__ */ nameOf("XObject");
const nBBox = /* @__PURE__ */ nameOf("BBox");
const nMatrixKey = /* @__PURE__ */ nameOf("Matrix");
const ANNOT_HIDDEN = 1 << 1;
const ANNOT_NOVIEW = 1 << 5;

type Matrix = [number, number, number, number, number, number];

function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Placement matrix for an appearance stream inside its annotation rect (12.5.5). */
function placement(
  bbox: [number, number, number, number],
  matrix: Matrix,
  rect: [number, number, number, number],
): Matrix | null {
  const c = [
    apply(matrix, bbox[0], bbox[1]),
    apply(matrix, bbox[2], bbox[1]),
    apply(matrix, bbox[2], bbox[3]),
    apply(matrix, bbox[0], bbox[3]),
  ];
  const bx0 = Math.min(...c.map((p) => p[0])),
    bx1 = Math.max(...c.map((p) => p[0]));
  const by0 = Math.min(...c.map((p) => p[1])),
    by1 = Math.max(...c.map((p) => p[1]));
  const bw = bx1 - bx0,
    bh = by1 - by0;
  if (!(bw > 1e-9) || !(bh > 1e-9)) return null;
  const sx = (rect[2] - rect[0]) / bw;
  const sy = (rect[3] - rect[1]) / bh;
  return [sx, 0, 0, sy, rect[0] - bx0 * sx, rect[1] - by0 * sy];
}

export interface FlattenResult {
  /** Widgets whose appearance was drawn onto the page. */
  baked: number;
  /** Widgets removed with nothing to draw — an unchecked box, an empty signature. */
  dropped: number;
  /** Widgets left in place, with why (currently only hidden ones). */
  skipped: Array<{ reason: string }>;
}

/** Bake widget annotations into page content. `keepOtherAnnots` leaves non-widget annotations
 * (links, stamps) in place. */
export function flatten(doc: PdfDocument, opts: { keepOtherAnnots?: boolean } = {}): FlattenResult {
  const keepOthers = opts.keepOtherAnnots !== false;
  let baked = 0;
  let dropped = 0;
  const skipped: Array<{ reason: string }> = [];

  const pages = doc.pages();
  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi]!;
    const annots = doc.array(page.get(N.Annots));
    if (!annots || annots.length === 0) continue;

    const draws: string[] = [];
    const xobjects: Array<[string, PdfValue]> = [];
    const keep: PdfValue[] = [];
    let seq = 0;

    for (const a of annots) {
      const w = doc.dict(a);
      if (!w) continue;
      if (doc.resolve(w.get(N.Subtype)) !== N.Widget) {
        if (keepOthers) keep.push(a);
        continue;
      }

      const flags = doc.numberOf(w.get(N.F), 0);
      if (flags & (ANNOT_HIDDEN | ANNOT_NOVIEW)) {
        skipped.push({ reason: "hidden" });
        keep.push(a); // reported as skipped, so it must survive in /Annots
        continue;
      }

      // /AP /N is either the stream itself or a dict of appearance states keyed by /AS.
      let ap = doc.dict(w.get(N.AP));
      let nStream = ap ? doc.resolve(ap.get(N.N)) : undefined;
      let apState: Name | null = null;
      if (isDict(nStream) && !isStream(nStream)) {
        const as = doc.resolve(w.get(N.AS));
        apState = isName(as) ? as : null;
        nStream = apState ? doc.resolve(nStream.get(apState)) : undefined;
      }

      // Empty forms commonly carry no /AP at all — every IRS form in the corpus relies on
      // /NeedAppearances and leaves the widget bare. There is nothing to bake, but the widget
      // still has to go, and a filled value still has to become visible. Generate the appearance
      // from the current /V rather than skipping.
      if (!isStream(nStream)) {
        const kind = fieldKind(doc, w);
        if (kind === "text" || kind === "choice") {
          const v = doc.resolve(doc.inherited(w, N.V));
          const text = isString(v) ? v.text : "";
          const field = doc.dict(w.get(N.Parent)) ?? w;
          if (setTextAppearance(doc, w, field, text) !== null) {
            ap = doc.dict(w.get(N.AP));
            nStream = ap ? doc.resolve(ap.get(N.N)) : undefined;
          }
        }
      }
      if (!isStream(nStream)) {
        // Still nothing to draw (an unchecked box, a signature). Flattening removes the form, so
        // the widget is dropped rather than preserved — leaving it would keep the field live.
        dropped++;
        continue;
      }

      const rect = doc.rect(w.get(N.Rect));
      if (!rect) {
        skipped.push({ reason: "no rect" });
        keep.push(a); // reported as skipped, so it must survive in /Annots
        continue;
      }

      const bboxArr = doc.array(nStream.get(nBBox));
      const bbox: [number, number, number, number] =
        bboxArr && bboxArr.length >= 4
          ? [
              doc.numberOf(bboxArr[0], 0),
              doc.numberOf(bboxArr[1], 0),
              doc.numberOf(bboxArr[2], 0),
              doc.numberOf(bboxArr[3], 0),
            ]
          : [0, 0, rect[2] - rect[0], rect[3] - rect[1]];
      const mArr = doc.array(nStream.get(nMatrixKey));
      const matrix: Matrix =
        mArr && mArr.length >= 6
          ? [
              doc.numberOf(mArr[0], 1),
              doc.numberOf(mArr[1], 0),
              doc.numberOf(mArr[2], 0),
              doc.numberOf(mArr[3], 1),
              doc.numberOf(mArr[4], 0),
              doc.numberOf(mArr[5], 0),
            ]
          : [1, 0, 0, 1, 0, 0];

      const pm = placement(
        [
          Math.min(bbox[0], bbox[2]),
          Math.min(bbox[1], bbox[3]),
          Math.max(bbox[0], bbox[2]),
          Math.max(bbox[1], bbox[3]),
        ],
        matrix,
        rect,
      );
      if (!pm) {
        skipped.push({ reason: "degenerate bbox" });
        keep.push(a); // reported as skipped, so it must survive in /Annots
        continue;
      }

      const resName = `FzW${pi}_${seq++}`;
      // Reference the appearance object rather than inlining it — several widgets commonly share
      // one stream. If /AP held the stream directly rather than by reference, promote it to its
      // own object so the page resource can point at it.
      let apRef = apRefOf(doc, ap!, apState);
      if (apRef === null) apRef = refOf(doc.alloc(nStream), 0);
      xobjects.push([resName, apRef]);
      draws.push(
        new ContentBuilder()
          .save()
          .concat(pm[0], pm[1], pm[2], pm[3], pm[4], pm[5])
          .xobject(resName)
          .restore()
          .toString()
          .trim(),
      );
      baked++;
    }

    if (draws.length === 0) {
      // Nothing drawn, but widgets may have been dropped — the /Annots list still changed.
      if (keep.length !== annots.length) {
        page.set(N.Annots, keep);
        markPage(doc, page, pi);
      }
      continue;
    }

    addResources(doc, page, xobjects);
    appendContent(doc, page, draws.join("\n"));
    page.set(N.Annots, keep);
    markPage(doc, page, pi);
  }

  // Drop the form: an /AcroForm whose widgets are gone leaves orphaned /Fields, which is the same
  // half-flattened state pdfium's own bake produces and which readers then disagree about.
  const cat = doc.catalog;
  if (cat && (baked > 0 || dropped > 0)) {
    const catRef = doc.trailer.get(N.Root);
    cat.delete(N.AcroForm);
    if (isRef(catRef)) doc.update(catRef.num, cat);
  }
  return { baked, dropped, skipped };
}

/** The indirect reference to the widget's /AP /N, so the XObject entry stays a reference.
 *
 * `state` is the /AS-selected key. It is required rather than optional: this used to return the
 * first reference in the state dictionary, which meant an unchecked box whose /AP listed /Yes
 * before /Off was flattened using its *checked* appearance. */
function apRefOf(doc: PdfDocument, ap: PdfDict, state: Name | null): PdfValue | null {
  const n = ap.get(N.N);
  if (isRef(n)) return n;
  const resolved = doc.resolve(n);
  if (isDict(resolved) && !isStream(resolved)) {
    if (!state) return null; // a state dict with no /AS selects nothing
    const entry = resolved.get(state);
    return isRef(entry) ? entry : null;
  }
  return null;
}

function markPage(doc: PdfDocument, page: PdfDict, pi: number): void {
  const num = doc.pageNum(pi);
  if (num >= 0) doc.update(num, page);
}

function addResources(doc: PdfDocument, page: PdfDict, entries: Array<[string, PdfValue]>): void {
  let res = doc.dict(page.get(N.Resources));
  if (!res) {
    // Resources may be inherited; give this page its own so we do not mutate a shared node.
    const inherited = doc.dict(doc.inherited(page, N.Resources));
    res = new PdfDict();
    if (inherited) for (const [k, v] of inherited.entries()) res.set(k, v);
    page.set(N.Resources, res);
  }
  let xo = doc.dict(res.get(nXObject));
  if (!xo) {
    xo = new PdfDict();
    res.set(nXObject, xo);
  }
  for (const [name, ref] of entries) xo.set(nameOf(name), ref);
  // Either level may be an indirect object; mutating a resolved one is invisible to the writer
  // unless that object is marked, not just the page that points at it.
  doc.touch(res.get(nXObject));
  doc.touch(page.get(N.Resources));
}

/** Wrap the page's existing content in q/Q and append our draws after it. */
function appendContent(doc: PdfDocument, page: PdfDict, ops: string): void {
  const save = new PdfStream();
  save.rawOverride = Uint8Array.from("q\n", (c) => c.charCodeAt(0));
  const saveNum = doc.alloc(save);

  const draw = new PdfStream();
  draw.rawOverride = Uint8Array.from(`Q\n${ops}\n`, (c) => c.charCodeAt(0) & 0xff);
  const drawNum = doc.alloc(draw);

  // Resolve before the isArray test so a /Contents that is an indirect ref to an array is
  // recognised, but keep the raw ref in the single-stream branch — array entries must each
  // resolve to a stream, and inlining one would produce an entry readers skip.
  const existing = page.get(N.Contents);
  const resolvedExisting = doc.resolve(existing);
  const list: PdfValue[] = [];
  list.push(refOf(saveNum, 0));
  if (isArray(resolvedExisting)) list.push(...resolvedExisting);
  else if (existing !== undefined && existing !== null) list.push(existing);
  list.push(refOf(drawNum, 0));
  page.set(N.Contents, list);
}
