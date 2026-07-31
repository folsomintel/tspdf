/** A page, as an object you can ask questions of.
 *
 * Everything here already existed as a free function taking `(doc, pageIndex, …)`. Threading those
 * two arguments through every call was the single largest ergonomic cost of the old surface, so
 * this binds them once. Each method is a one-line delegation and holds no state beyond the pair,
 * which keeps the free functions usable on their own for anyone who prefers them.
 *
 * This module deliberately sits above the core layering: it reaches into text/ and form/, which
 * doc.ts otherwise never does. That is the accepted cost of a facade — see README. */
import type { PdfDict } from "../core/objects.ts";
import type { PdfDocument } from "./doc.ts";
import {
  getBox,
  setBox,
  getRotation,
  setRotation,
  setSize,
  type BoxName,
  type Rect,
} from "./page-geom.ts";
import { getPageLabel } from "./page-labels.ts";
import { getPageText, searchPage, type SearchHit, type SearchOptions } from "../text/search.ts";
import { extractGlyphs, type TextGlyph } from "../text/content.ts";
import { widgets, type ProtoWidget } from "../form/acroform.ts";

export class Page {
  constructor(
    readonly doc: PdfDocument,
    readonly index: number,
  ) {}

  /** The underlying page dictionary, for anything this facade does not cover. */
  get dict(): PdfDict | null {
    return this.doc.pages()[this.index] ?? null;
  }

  // ---- text ------------------------------------------------------------------------------------

  text(opts: { allowRestricted?: boolean } = {}): string {
    return getPageText(this.doc, this.index, opts);
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    return searchPage(this.doc, this.index, query, opts);
  }

  glyphs(opts: { allowRestricted?: boolean } = {}): TextGlyph[] {
    return extractGlyphs(this.doc, this.index, opts);
  }

  // ---- form ------------------------------------------------------------------------------------

  widgets(): ProtoWidget[] {
    return widgets(this.doc, this.index);
  }

  // ---- geometry --------------------------------------------------------------------------------

  box(name: BoxName = "MediaBox"): Rect {
    return getBox(this.doc, this.index, name);
  }

  setBox(name: BoxName, rect: Rect): void {
    setBox(this.doc, this.index, name, rect);
  }

  /** Width and height of the crop box, after rotation. */
  get size(): { width: number; height: number } {
    const [x0, y0, x1, y1] = this.box("CropBox");
    const w = x1 - x0;
    const h = y1 - y0;
    return (this.rotation / 90) % 2 === 0 ? { width: w, height: h } : { width: h, height: w };
  }

  setSize(width: number, height: number): void {
    setSize(this.doc, this.index, width, height);
  }

  get rotation(): number {
    return getRotation(this.doc, this.index);
  }

  /** Returns false when the page does not exist. A property setter would discard that, which is
   * the same reason `Field` exposes `setValue()` rather than a writable `value`. */
  setRotation(degrees: number): boolean {
    return setRotation(this.doc, this.index, degrees);
  }

  /** The page's label (`/PageLabels`), which is not always its index — front matter is often
   * numbered i, ii, iii. Falls back to the 1-based index when the document declares none. */
  get label(): string {
    return getPageLabel(this.doc, this.index);
  }
}
