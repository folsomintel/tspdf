/** Page labels — the numbering a reader shows, which is not the page index.
 *
 * A document with front matter labels its pages i, ii, iii, 1, 2, 3. /PageLabels is a number tree
 * mapping the index where a numbering style starts to that style, so the label for page N comes
 * from the nearest preceding entry. */
import { N, nameOf } from "../core/names.ts";
import { isString, type PdfDict } from "../core/objects.ts";
import type { PdfDocument } from "./doc.ts";

const nPageLabels = /* @__PURE__ */ nameOf("PageLabels");
const nNums = /* @__PURE__ */ nameOf("Nums");
const nS = /* @__PURE__ */ nameOf("S");
const nP = /* @__PURE__ */ nameOf("P");
const nSt = /* @__PURE__ */ nameOf("St");

interface LabelRange {
  start: number;
  style: string;
  prefix: string;
  first: number;
}

/** Labels for every page, in order. Falls back to 1-based decimal when the document has none. */
export function getPageLabels(doc: PdfDocument): string[] {
  const n = doc.pageCount;
  const ranges = readRanges(doc);
  if (ranges.length === 0) return Array.from({ length: n }, (_, i) => String(i + 1));

  const out: string[] = [];
  let r = 0;
  for (let i = 0; i < n; i++) {
    while (r + 1 < ranges.length && ranges[r + 1]!.start <= i) r++;
    const range = ranges[r]!;
    const ordinal = range.first + (i - range.start);
    out.push(range.prefix + formatLabel(ordinal, range.style));
  }
  return out;
}

export function getPageLabel(doc: PdfDocument, index: number): string {
  return getPageLabels(doc)[index] ?? String(index + 1);
}

function readRanges(doc: PdfDocument): LabelRange[] {
  const cat = doc.catalog;
  const root = cat ? doc.dict(cat.get(nPageLabels)) : null;
  if (!root) return [];

  const out: LabelRange[] = [];
  const visit = (node: PdfDict | null, depth: number): void => {
    if (!node || depth > 32 || out.length > 10_000) return;
    const nums = doc.array(node.get(nNums));
    if (nums) {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const start = doc.numberOf(nums[i], -1);
        const d = doc.dict(nums[i + 1]);
        if (start < 0 || !d) continue;
        const style = doc.name(d.get(nS));
        const prefix = doc.resolve(d.get(nP));
        out.push({
          start,
          style: style ? style.text : "",
          prefix: isString(prefix) ? prefix.text : "",
          first: doc.numberOf(d.get(nSt), 1),
        });
      }
    }
    for (const kid of doc.array(node.get(N.Kids)) ?? []) visit(doc.dict(kid), depth + 1);
  };
  visit(root, 0);
  out.sort((a, b) => a.start - b.start);
  return out;
}

/** /S styles: D decimal, R/r Roman, A/a alphabetic. No style means prefix only. */
function formatLabel(n: number, style: string): string {
  if (n < 1) return "";
  switch (style) {
    case "D":
      return String(n);
    case "R":
      return roman(n);
    case "r":
      return roman(n).toLowerCase();
    case "A":
      return alpha(n);
    case "a":
      return alpha(n).toLowerCase();
    default:
      return "";
  }
}

function roman(n: number): string {
  const table: Array<[number, string]> = [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ];
  let out = "";
  for (const [v, s] of table)
    while (n >= v) {
      out += s;
      n -= v;
    }
  return out;
}

/** A–Z, then AA–ZZ, as the spec specifies: the letter repeats rather than carrying. */
function alpha(n: number): string {
  const letter = String.fromCharCode(65 + ((n - 1) % 26));
  return letter.repeat(Math.floor((n - 1) / 26) + 1);
}
