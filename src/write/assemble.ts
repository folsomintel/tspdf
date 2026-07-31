/** Document assembly: create, add, remove, copy, merge, split.
 *
 * The page tree we build is flat — one /Pages root whose /Kids are the pages. Balanced trees exist
 * to make random access cheap in readers that do not index; every modern reader indexes, and a
 * flat tree makes insertion and removal O(1) edits instead of rebalancing.
 *
 * Copying between documents is the interesting part. A page is not a value: it is the root of a
 * graph that reaches fonts, images, and often back into shared resources. Grafting deep-copies
 * that graph into the destination while remapping every reference, memoising so a font shared by
 * ten pages is copied once, and reserving the destination object number *before* recursing so a
 * cycle terminates. */
import { N, nameOf } from "../core/names.ts";
import {
  PdfDict,
  PdfStream,
  refOf,
  isDict,
  isStream,
  isRef,
  isArray,
  type PdfValue,
} from "../core/objects.ts";
import { PdfDocument } from "../doc/doc.ts";
import { LETTER, type Rect } from "../doc/page-geom.ts";
const nDR = /* @__PURE__ */ nameOf("DR");
const nQ = /* @__PURE__ */ nameOf("Q");

/** The smallest valid PDF: a catalog and an empty page tree. `create()` opens this and then uses
 * the ordinary append-only machinery, so a synthesised document takes no special code path. */
function emptyPdfBytes(): Uint8Array {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>"];
  let out = "%PDF-1.7\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0) & 0xff);
}

/** A new, empty document. */
export function createDocument(): PdfDocument {
  return PdfDocument.open(emptyPdfBytes());
}

/** The /Pages root and its object number, or null if the catalog has no usable tree. */
function pagesRoot(doc: PdfDocument): { dict: PdfDict; num: number } | null {
  const cat = doc.catalog;
  if (!cat) return null;
  const raw = cat.get(N.Pages);
  const dict = doc.dict(raw);
  if (!dict || !isRef(raw)) return null;
  return { dict, num: raw.num };
}

/** Rewrite the root's /Kids and /Count from a flat list of page references. */
function writeKids(doc: PdfDocument, kids: PdfValue[]): boolean {
  const root = pagesRoot(doc);
  if (!root) return false;
  root.dict.set(N.Kids, kids);
  root.dict.set(N.Count, kids.length);
  doc.update(root.num, root.dict);
  doc.invalidatePages();
  return true;
}

/** Current page references, in order. Reads the root rather than `pages()` so it stays correct
 * between edits. */
function currentKids(doc: PdfDocument): PdfValue[] {
  const root = pagesRoot(doc);
  if (!root) return [];
  return [...(doc.array(root.dict.get(N.Kids)) ?? [])];
}

export interface AddPageOptions {
  /** Defaults to US Letter. */
  size?: Rect;
  /** Insert before this index; appended when omitted or out of range. */
  index?: number;
}

/** Add a blank page. Returns its index. */
export function addPage(doc: PdfDocument, opts: AddPageOptions = {}): number {
  const root = pagesRoot(doc);
  if (!root) throw new Error("addPage: document has no page tree");

  const page = new PdfDict();
  page.set(N.Type, N.Page);
  page.set(N.Parent, refOf(root.num, 0));
  page.set(N.MediaBox, [...(opts.size ?? LETTER)]);
  page.set(N.Resources, new PdfDict());
  const ref = refOf(doc.alloc(page), 0);

  const kids = currentKids(doc);
  const at =
    opts.index === undefined ? kids.length : Math.max(0, Math.min(opts.index, kids.length));
  kids.splice(at, 0, ref);
  writeKids(doc, kids);
  return at;
}

/** Remove a page by index. The page object itself is left in the file — an incremental update
 * cannot delete bytes, and an orphaned object costs only its own size. */
export function removePage(doc: PdfDocument, index: number): boolean {
  const kids = currentKids(doc);
  if (index < 0 || index >= kids.length) return false;
  kids.splice(index, 1);
  return writeKids(doc, kids);
}

/** Move a page. Returns false if either index is out of range. */
export function movePage(doc: PdfDocument, from: number, to: number): boolean {
  const kids = currentKids(doc);
  if (from < 0 || from >= kids.length || to < 0 || to >= kids.length) return false;
  const [ref] = kids.splice(from, 1);
  kids.splice(to, 0, ref!);
  return writeKids(doc, kids);
}

// ------------------------------------------------------------------------------------ grafting

/** Deep-copy an object graph from one document into another, remapping references.
 *
 * `memo` maps source object number to destination object number and must be reused across calls
 * within one copy operation, so shared resources are copied once. */
export class Grafter {
  private readonly memo = new Map<number, number>();

  constructor(
    private readonly src: PdfDocument,
    private readonly dst: PdfDocument,
  ) {}

  /** Number of source objects copied so far. */
  get copied(): number {
    return this.memo.size;
  }

  value(v: PdfValue | undefined, depth = 0): PdfValue {
    if (v === undefined || v === null || depth > 64) return null;
    if (typeof v === "boolean" || typeof v === "number") return v;
    if (isRef(v)) return refOf(this.reference(v.num, depth), 0);
    if (isArray(v)) return v.map((x) => this.value(x, depth + 1));
    if (isStream(v)) return this.stream(v, depth);
    if (isDict(v)) return this.dict(v, depth);
    return v; // names and strings are immutable values; sharing them is safe
  }

  private dict(d: PdfDict, depth: number): PdfDict {
    const out = new PdfDict();
    for (const [k, val] of d.entries()) out.set(k, this.value(val, depth + 1));
    return out;
  }

  private stream(s: PdfStream, depth: number): PdfStream {
    const out = new PdfStream();
    for (const [k, val] of s.entries()) out.set(k, this.value(val, depth + 1));
    if (this.src.encrypted) {
      // Raw bytes are ciphertext under the source's key, which the destination cannot read.
      // Decode to plaintext and drop the filters rather than re-encrypting into a foreign scheme.
      out.rawOverride = this.src.streamData(s);
      out.delete(N.Filter);
      out.delete(N.DecodeParms);
      out.delete(N.DP);
    } else {
      out.rawOverride = s.raw(this.src.buf).slice();
    }
    out.set(N.Length, out.rawOverride.length);
    return out;
  }

  /** Copy the object `num` points at, reserving its destination number before recursing so a
   * reference cycle terminates instead of overflowing the stack. */
  private reference(num: number, depth: number): number {
    const seen = this.memo.get(num);
    if (seen !== undefined) return seen;

    const dstNum = this.dst.alloc(null);
    this.memo.set(num, dstNum);
    this.dst.update(dstNum, this.value(this.src.obj(num), depth + 1));
    return dstNum;
  }
}

/** Copy pages from `src` into `dst`, appending them. Returns the new indices.
 *
 * The copied page's /Parent is rewritten to the destination root: keeping the source's would
 * either drag the entire source page tree along or leave a dangling reference. */
export function copyPages(src: PdfDocument, dst: PdfDocument, indices?: number[]): number[] {
  const root = pagesRoot(dst);
  if (!root) throw new Error("copyPages: destination has no page tree");

  const srcPages = src.pages();
  const want = indices ?? srcPages.map((_, i) => i);
  const grafter = new Grafter(src, dst);
  const kids = currentKids(dst);
  const added: number[] = [];

  for (const i of want) {
    const page = srcPages[i];
    if (!page) continue;

    const copy = new PdfDict();
    for (const [k, v] of page.entries()) {
      if (k === N.Parent) continue; // the destination tree owns this page now
      copy.set(k, grafter.value(v));
    }
    // Inheritable attributes must be materialised: the source's ancestors are not coming with us.
    for (const key of [N.MediaBox, N.Resources, N.CropBox, N.Rotate]) {
      if (!copy.has(key)) {
        const inherited = src.inherited(page, key);
        if (inherited !== undefined) copy.set(key, grafter.value(inherited));
      }
    }
    copy.set(N.Type, N.Page);
    copy.set(N.Parent, refOf(root.num, 0));

    const ref = refOf(dst.alloc(copy), 0);
    kids.push(ref);
    added.push(kids.length - 1);
  }

  writeKids(dst, kids);
  adoptAcroForm(src, dst, grafter, added);
  return added;
}

/** Re-root grafted widgets under the destination's /AcroForm.
 *
 * Copying a page brings its /Annots along, so the widget annotations arrive — but a widget is only
 * a *field* by virtue of being reachable from /AcroForm /Fields. Without this the copy renders
 * correctly and `Form.fields()` finds nothing, which is the worst combination: it looks fine and
 * cannot be filled. */
function adoptAcroForm(
  src: PdfDocument,
  dst: PdfDocument,
  grafter: Grafter,
  addedPages: number[],
): void {
  if (addedPages.length === 0) return;
  const srcCat = src.dict(src.trailer.get(N.Root));
  const srcForm = srcCat ? src.dict(srcCat.get(N.AcroForm)) : null;
  if (!srcForm) return;

  const dstCat = dst.dict(dst.trailer.get(N.Root));
  if (!dstCat) return;
  let dstForm = dst.dict(dstCat.get(N.AcroForm));
  if (!dstForm) {
    dstForm = new PdfDict();
    // Carry the form-wide defaults; without /DR and /DA the appearance generator has no font.
    for (const key of [N.DA, nDR, nQ, N.NeedAppearances]) {
      const v = srcForm.get(key);
      if (v !== undefined) dstForm.set(key, grafter.value(v));
    }
    dstForm.set(N.Fields, []);
    dstCat.set(N.AcroForm, dstForm);
    markCatalog(dst, dstCat);
  }

  const fields = dst.array(dstForm.get(N.Fields)) ?? [];
  const seen = new Set<number>();
  for (const f of fields) if (isRef(f)) seen.add(f.num);

  // A widget's field is its topmost /Parent — split fields hang several widgets off one field.
  for (const pageIndex of addedPages) {
    const page = dst.pages()[pageIndex];
    if (!page) continue;
    for (const a of dst.array(page.get(N.Annots)) ?? []) {
      if (!isRef(a)) continue;
      const w = dst.dict(a);
      if (!w || dst.resolve(w.get(N.Subtype)) !== N.Widget) continue;
      let topRef: PdfValue = a;
      let node: PdfDict | null = w;
      for (let hops = 0; node && hops < 64; hops++) {
        const parent = node.get(N.Parent);
        if (!isRef(parent)) break;
        topRef = parent;
        node = dst.dict(parent);
      }
      if (isRef(topRef) && !seen.has(topRef.num)) {
        seen.add(topRef.num);
        fields.push(topRef);
      }
    }
  }
  dstForm.set(N.Fields, fields);
  dst.touch(dstForm.get(N.Fields));
  dst.touch(dstCat.get(N.AcroForm));
  markCatalog(dst, dstCat);
}

/** Dirty the catalog through the trailer's /Root reference. */
function markCatalog(doc: PdfDocument, cat: PdfDict): void {
  const rootRef = doc.trailer.get(N.Root);
  if (isRef(rootRef)) doc.update(rootRef.num, cat);
}

/** Concatenate documents into a new one, in order. */
export function mergeDocuments(docs: PdfDocument[]): PdfDocument {
  const out = createDocument();
  for (const d of docs) copyPages(d, out);
  return out;
}

/** Extract page ranges into separate documents. Ranges are inclusive index pairs. */
export function splitDocument(doc: PdfDocument, ranges: Array<[number, number]>): PdfDocument[] {
  return ranges.map(([from, to]) => {
    const out = createDocument();
    const idx: number[] = [];
    for (let i = from; i <= to; i++) idx.push(i);
    copyPages(doc, out, idx);
    return out;
  });
}
