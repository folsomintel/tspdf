/** Outline (bookmark) tree, and destination resolution.
 *
 * An outline entry points at a destination either directly (/Dest) or through a GoTo action
 * (/A << /S /GoTo /D … >>), and that destination may be an explicit array or a name that has to be
 * looked up in /Dests or the /Names name tree. Readers handle all four; so do we, because an
 * outline that cannot say which page it points to is not much use. */
import { N, nameOf } from "../core/names.ts";
import { isArray, isName, isRef, isString, type PdfDict, type PdfValue } from "../core/objects.ts";
import type { PdfDocument } from "./doc.ts";

const nOutlines = /* @__PURE__ */ nameOf("Outlines");
const nNext = /* @__PURE__ */ nameOf("Next");
const nTitleKey = /* @__PURE__ */ nameOf("Title");
const nDest = /* @__PURE__ */ nameOf("Dest");
const nA = /* @__PURE__ */ nameOf("A");
const nD = /* @__PURE__ */ nameOf("D");
const nNames = /* @__PURE__ */ nameOf("Names");
const nDests = /* @__PURE__ */ nameOf("Dests");
const nLimits = /* @__PURE__ */ nameOf("Limits");
const nCount = /* @__PURE__ */ nameOf("Count");

export interface OutlineItem {
  title: string;
  /** Zero-based page index, or -1 when the destination could not be resolved. */
  page: number;
  /** Whether the entry is drawn expanded (positive /Count). */
  open: boolean;
  children: OutlineItem[];
}

/** The outline tree, or an empty array when the document has none. */
export function getOutline(doc: PdfDocument, maxItems = 10_000): OutlineItem[] {
  const cat = doc.catalog;
  const root = cat ? doc.dict(cat.get(nOutlines)) : null;
  if (!root) return [];

  const pageIndex = buildPageIndex(doc);
  let budget = maxItems;
  const seen = new Set<PdfDict>();

  const walk = (firstRef: PdfValue | undefined, depth: number): OutlineItem[] => {
    // Depth is fixed for the whole sibling chain, so testing it per iteration was pointless.
    if (depth >= 32) return [];
    const out: OutlineItem[] = [];
    let cur = doc.dict(firstRef);
    // Sibling chains in damaged files can loop; `seen` bounds them, `budget` bounds size.
    while (cur && budget-- > 0 && !seen.has(cur)) {
      seen.add(cur);
      const t = doc.resolve(cur.get(nTitleKey));
      out.push({
        title: isString(t) ? t.text : "",
        page: resolveDestination(doc, cur, pageIndex),
        open: doc.numberOf(cur.get(nCount), 0) > 0,
        children: walk(cur.get(N.First), depth + 1),
      });
      cur = doc.dict(cur.get(nNext));
    }
    return out;
  };

  return walk(root.get(N.First), 0);
}

/** Page object number -> index, so a destination's page reference becomes an index. */
function buildPageIndex(doc: PdfDocument): Map<number, number> {
  const m = new Map<number, number>();
  const n = doc.pageCount;
  for (let i = 0; i < n; i++) {
    const num = doc.pageNum(i);
    if (num >= 0) m.set(num, i);
  }
  return m;
}

/** Follow /Dest or /A /D to a page index. */
function resolveDestination(
  doc: PdfDocument,
  item: PdfDict,
  pageIndex: Map<number, number>,
): number {
  let dest: PdfValue | undefined = item.get(nDest);
  if (dest === undefined) {
    const action = doc.dict(item.get(nA));
    if (action) dest = action.get(nD);
  }
  return destToPage(doc, dest, pageIndex);
}

export function destToPage(
  doc: PdfDocument,
  dest: PdfValue | undefined,
  pageIndex?: Map<number, number>,
): number {
  const idx = pageIndex ?? buildPageIndex(doc);
  let d = dest;

  // A named destination is a string (name tree) or a name (the older /Dests dictionary).
  if (isString(d)) d = lookupNamedDest(doc, d.text) ?? d;
  else if (d && typeof d === "object" && "id" in d) {
    const cat = doc.catalog;
    const dests = cat ? doc.dict(cat.get(nDests)) : null;
    if (dests && isName(d)) d = dests.get(d);
  }

  const arr = doc.array(d);
  if (!arr || arr.length === 0) return -1;
  const target = arr[0];
  if (isRef(target)) return idx.get(target.num) ?? -1;
  // Some producers store the page index directly rather than a reference.
  const n = doc.numberOf(target, -1);
  return Number.isInteger(n) && n >= 0 && n < doc.pageCount ? n : -1;
}

/** Search the /Names /Dests name tree, which is sorted and may be nested. */
function lookupNamedDest(doc: PdfDocument, name: string): PdfValue | undefined {
  const cat = doc.catalog;
  const names = cat ? doc.dict(cat.get(nNames)) : null;
  const root = names ? doc.dict(names.get(nDests)) : null;
  if (!root) return undefined;

  const visit = (node: PdfDict | null, depth: number): PdfValue | undefined => {
    if (!node || depth > 32) return undefined;
    const limits = doc.array(node.get(nLimits));
    if (limits && limits.length >= 2) {
      const lo = doc.resolve(limits[0]),
        hi = doc.resolve(limits[1]);
      if (isString(lo) && isString(hi) && (name < lo.text || name > hi.text)) return undefined;
    }
    const pairs = doc.array(node.get(nNames));
    if (pairs) {
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        const k = doc.resolve(pairs[i]);
        if (isString(k) && k.text === name) {
          const v = doc.resolve(pairs[i + 1]);
          // The value is either the destination array or a dict with /D.
          if (isArray(v)) return v;
          const vd = doc.dict(pairs[i + 1]);
          return vd ? vd.get(nD) : undefined;
        }
      }
    }
    for (const kid of doc.array(node.get(N.Kids)) ?? []) {
      const found = visit(doc.dict(kid), depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(root, 0);
}
