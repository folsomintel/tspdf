/** Page boxes and rotation.
 *
 * All five boxes are inheritable through /Parent, so reading one means walking the page tree —
 * a page with no /MediaBox of its own is not a page without a MediaBox. */
import { N, nameOf, type Name } from "../core/names.ts";
import { type PdfDict } from "../core/objects.ts";
import type { PdfDocument } from "./doc.ts";

const nBleedBox = /* @__PURE__ */ nameOf("BleedBox");
const nTrimBox = /* @__PURE__ */ nameOf("TrimBox");
const nArtBox = /* @__PURE__ */ nameOf("ArtBox");

export type BoxName = "MediaBox" | "CropBox" | "BleedBox" | "TrimBox" | "ArtBox";
export type Rect = [number, number, number, number];

const BOX: Record<BoxName, Name> = {
  MediaBox: N.MediaBox,
  CropBox: N.CropBox,
  BleedBox: nBleedBox,
  TrimBox: nTrimBox,
  ArtBox: nArtBox,
};

/** US Letter, the fallback every reader uses when /MediaBox is missing entirely. */
export const LETTER: Rect = [0, 0, 612, 792];

/** A page box, resolved through inheritance, normalised so x0<=x1 and y0<=y1.
 *
 * Defaulting follows the spec's containment rules: the crop box defaults to the media box, and
 * bleed/trim/art default to the crop box. */
export function getBox(doc: PdfDocument, pageIndex: number, box: BoxName = "MediaBox"): Rect {
  const page = doc.pages()[pageIndex];
  if (!page) return LETTER;
  const own = doc.rect(doc.inherited(page, BOX[box]));
  if (own) return own;
  if (box === "MediaBox") return LETTER;
  if (box === "CropBox") return getBox(doc, pageIndex, "MediaBox");
  return getBox(doc, pageIndex, "CropBox");
}

export function setBox(doc: PdfDocument, pageIndex: number, box: BoxName, rect: Rect): boolean {
  const page = doc.pages()[pageIndex];
  if (!page) return false;
  const [x0, y0, x1, y1] = rect;
  page.set(BOX[box], [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]);
  return markPage(doc, pageIndex, page);
}

/** Page rotation in degrees, always normalised to 0/90/180/270. */
export function getRotation(doc: PdfDocument, pageIndex: number): number {
  const page = doc.pages()[pageIndex];
  if (!page) return 0;
  const raw = doc.numberOf(doc.inherited(page, N.Rotate), 0);
  return normaliseRotation(raw);
}

export function setRotation(doc: PdfDocument, pageIndex: number, degrees: number): boolean {
  const page = doc.pages()[pageIndex];
  if (!page) return false;
  page.set(N.Rotate, normaliseRotation(degrees));
  return markPage(doc, pageIndex, page);
}

/** The spec requires a multiple of 90; readers normalise, so we do too rather than reject. */
function normaliseRotation(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const r = (Math.round(deg / 90) * 90) % 360;
  return r < 0 ? r + 360 : r;
}

/** Resize by setting the media box, keeping the origin. Crop box is narrowed to match when it
 * would otherwise fall outside — a crop box larger than its media box is invalid. */
export function setSize(
  doc: PdfDocument,
  pageIndex: number,
  width: number,
  height: number,
): boolean {
  const media = getBox(doc, pageIndex, "MediaBox");
  if (
    !setBox(doc, pageIndex, "MediaBox", [media[0], media[1], media[0] + width, media[1] + height])
  ) {
    return false;
  }
  const page = doc.pages()[pageIndex]!;
  if (page.has(N.CropBox)) {
    const c = getBox(doc, pageIndex, "CropBox");
    setBox(doc, pageIndex, "CropBox", [
      Math.max(c[0], media[0]),
      Math.max(c[1], media[1]),
      Math.min(c[2], media[0] + width),
      Math.min(c[3], media[1] + height),
    ]);
  }
  return true;
}

function markPage(doc: PdfDocument, pageIndex: number, page: PdfDict): boolean {
  const num = doc.pageNum(pageIndex);
  if (num >= 0) doc.update(num, page);
  return num >= 0;
}
