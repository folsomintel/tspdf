/** Struct-of-arrays glyph store with a spatial index.
 *
 * The obvious representation holds page text as `Word[] = {text: string, boxes: [n,n,n,n][]}` and
 * answers every window query with `words.filter(w => w.boxes.some(overlaps))` — O(words × boxes)
 * per call, which hurts as soon as a caller queries a page repeatedly. Building that structure
 * also runs `String.fromCodePoint` and a `/\s/` regex once per glyph, and grows each word by `+=`.
 *
 * Here:
 *   - glyph geometry lives in four Float32Arrays and codes in one Uint32Array (5 allocations for
 *     the page, not one object per glyph)
 *   - words are index ranges into those arrays, with their own bbox arrays
 *   - a flat uniform grid (counting-sorted into two Uint32Arrays, no array-of-arrays) turns a
 *     window query into "visit the overlapping cells"
 *   - strings are materialised only for the words a query actually returns
 *
 * Deliberately identical in *output* to the existing implementation — bench/text.ts asserts that
 * character for character. This changes the data structure, not the algorithm. */

/** Matches JS `/\s/` exactly, since that is what the current implementation tests against. */
export function isSpaceCode(c: number): boolean {
  if (c === 0x20 || (c >= 0x09 && c <= 0x0d)) return true;
  if (c < 0x85) return false;
  return (
    c === 0x85 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

export interface GlyphSource {
  code: number;
  box: [number, number, number, number];
}

/** Which grid column/row a coordinate falls in, clamped to the grid. Free function rather than a
 * closure: it captures nothing and is called four times per word during construction. */
function cellOf(v: number, min: number, inv: number, max: number): number {
  const k = Math.floor((v - min) * inv);
  return k < 0 ? 0 : k >= max ? max - 1 : k;
}

export class GlyphPage {
  // per-glyph
  readonly gx0: Float32Array;
  readonly gy0: Float32Array;
  readonly gx1: Float32Array;
  readonly gy1: Float32Array;
  readonly code: Uint32Array;
  readonly glyphCount: number;

  // per-word: [start, end) into the glyph arrays, plus the word's bounding box
  readonly wStart: Uint32Array;
  readonly wEnd: Uint32Array;
  readonly wx0: Float32Array;
  readonly wy0: Float32Array;
  readonly wx1: Float32Array;
  readonly wy1: Float32Array;
  readonly wordCount: number;

  // flat uniform grid over words
  private readonly cellStart: Uint32Array;
  private readonly cellItems: Uint32Array;
  private readonly cols: number;
  private readonly rows: number;
  private readonly minX: number;
  private readonly minY: number;
  private readonly invW: number;
  private readonly invH: number;

  // dedupe scratch: stamped with a monotonically increasing query id, so a query never allocates
  private readonly stamp: Uint32Array;
  private queryId = 0;
  private readonly hits: Uint32Array;

  private readonly textCache: (string | null)[];

  constructor(chars: readonly GlyphSource[], cols = 16, rows = 64) {
    const n = chars.length;
    this.glyphCount = n;
    this.gx0 = new Float32Array(n);
    this.gy0 = new Float32Array(n);
    this.gx1 = new Float32Array(n);
    this.gy1 = new Float32Array(n);
    this.code = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      const c = chars[i]!;
      this.code[i] = c.code;
      this.gx0[i] = c.box[0];
      this.gy0[i] = c.box[1];
      this.gx1[i] = c.box[2];
      this.gy1[i] = c.box[3];
    }

    // --- word segmentation: identical rule to the current implementation ---
    const ws: number[] = [];
    const we: number[] = [];
    let cur = -1;
    for (let i = 0; i < n; i++) {
      const c = this.code[i]!;
      if (c === 0 || isSpaceCode(c)) {
        cur = -1;
        continue;
      }
      if (cur < 0) {
        cur = ws.length;
        ws.push(i);
        we.push(i + 1);
      } else we[cur] = i + 1;
    }
    const m = ws.length;
    this.wordCount = m;
    this.wStart = Uint32Array.from(ws);
    this.wEnd = Uint32Array.from(we);
    this.wx0 = new Float32Array(m);
    this.wy0 = new Float32Array(m);
    this.wx1 = new Float32Array(m);
    this.wy1 = new Float32Array(m);
    this.textCache = new Array(m).fill(null);

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let w = 0; w < m; w++) {
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (let i = this.wStart[w]!; i < this.wEnd[w]!; i++) {
        if (this.gx0[i]! < x0) x0 = this.gx0[i]!;
        if (this.gy0[i]! < y0) y0 = this.gy0[i]!;
        if (this.gx1[i]! > x1) x1 = this.gx1[i]!;
        if (this.gy1[i]! > y1) y1 = this.gy1[i]!;
      }
      this.wx0[w] = x0;
      this.wy0[w] = y0;
      this.wx1[w] = x1;
      this.wy1[w] = y1;
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
    }
    if (m === 0) {
      minX = minY = 0;
      maxX = maxY = 1;
    }

    // --- flat uniform grid, counting-sorted ---
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    this.minX = minX;
    this.minY = minY;
    const spanX = Math.max(1e-6, maxX - minX);
    const spanY = Math.max(1e-6, maxY - minY);
    this.invW = this.cols / spanX;
    this.invH = this.rows / spanY;

    const cellCount = this.cols * this.rows;
    const counts = new Uint32Array(cellCount + 1);
    for (let w = 0; w < m; w++) {
      const c0 = cellOf(this.wx0[w]!, minX, this.invW, this.cols);
      const c1 = cellOf(this.wx1[w]!, minX, this.invW, this.cols);
      const r0 = cellOf(this.wy0[w]!, minY, this.invH, this.rows);
      const r1 = cellOf(this.wy1[w]!, minY, this.invH, this.rows);
      for (let r = r0; r <= r1; r++)
        for (let c = c0; c <= c1; c++) counts[r * this.cols + c + 1]!++;
    }
    for (let i = 0; i < cellCount; i++) counts[i + 1]! += counts[i]!;
    this.cellStart = counts;
    this.cellItems = new Uint32Array(counts[cellCount]!);

    const fillPos = counts.slice(0, cellCount);
    for (let w = 0; w < m; w++) {
      const c0 = cellOf(this.wx0[w]!, minX, this.invW, this.cols);
      const c1 = cellOf(this.wx1[w]!, minX, this.invW, this.cols);
      const r0 = cellOf(this.wy0[w]!, minY, this.invH, this.rows);
      const r1 = cellOf(this.wy1[w]!, minY, this.invH, this.rows);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const cell = r * this.cols + c;
          this.cellItems[fillPos[cell]!++] = w;
        }
      }
    }

    this.stamp = new Uint32Array(m);
    this.hits = new Uint32Array(m);
  }

  /** Text of word `w`, built on first request. */
  wordText(w: number): string {
    const hit = this.textCache[w];
    // `hit` is `string | null | undefined`: null means "not built yet", undefined means the index
    // is out of range. Only the first is a cache hit.
    if (hit !== null && hit !== undefined) return hit;
    if (w >= this.wordCount) return "";
    let s = "";
    for (let i = this.wStart[w]!; i < this.wEnd[w]!; i++) {
      const c = this.code[i]!;
      // Codes come from an engine, not from us: pdfium reports 0 for unmapped glyphs and some
      // files carry values outside the Unicode range. fromCodePoint throws on those.
      s += c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : "";
    }
    return (this.textCache[w] = s);
  }

  private cellIdx(v: number, min: number, inv: number, max: number): number {
    const k = Math.floor((v - min) * inv);
    return k < 0 ? 0 : k >= max ? max - 1 : k;
  }

  /** Word indices whose *any glyph box* overlaps the window, in document order.
   * Returns a view into a reusable buffer — copy it if you need to keep it. */
  query(x0: number, y0: number, x1: number, y1: number): Uint32Array {
    const id = ++this.queryId;
    let nHits = 0;
    // Grid traversal usually visits cells in an order that already yields ascending word indices
    // (a single row of cells is the common case). Watching for that costs one comparison per hit
    // and skips the sort entirely most of the time.
    let ascending = true;
    let prev = -1;

    const c0 = this.cellIdx(x0, this.minX, this.invW, this.cols);
    const c1 = this.cellIdx(x1, this.minX, this.invW, this.cols);
    const r0 = this.cellIdx(y0, this.minY, this.invH, this.rows);
    const r1 = this.cellIdx(y1, this.minY, this.invH, this.rows);

    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * this.cols + c;
        const end = this.cellStart[cell + 1]!;
        for (let k = this.cellStart[cell]!; k < end; k++) {
          const w = this.cellItems[k]!;
          if (this.stamp[w] === id) continue;
          this.stamp[w] = id;
          // word bbox rejects most candidates before we touch per-glyph boxes
          if (this.wx1[w]! < x0 || this.wx0[w]! > x1 || this.wy1[w]! < y0 || this.wy0[w]! > y1)
            continue;
          // the contract is per-glyph overlap, never the word box — a long word must not be
          // pulled in by its bounding box alone
          let ok = false;
          for (let i = this.wStart[w]!, e = this.wEnd[w]!; i < e; i++) {
            if (this.gx1[i]! < x0 || this.gx0[i]! > x1 || this.gy1[i]! < y0 || this.gy0[i]! > y1)
              continue;
            ok = true;
            break;
          }
          if (ok) {
            if (w < prev) ascending = false;
            prev = w;
            this.hits[nHits++] = w;
          }
        }
      }
    }

    const out = this.hits.subarray(0, nHits);
    if (!ascending) out.sort(); // the contract is document order, not cell order
    return out;
  }

  /** Whitespace-collapsed text of every word overlapping the window. */
  windowText(x0: number, y0: number, x1: number, y1: number): string {
    const hits = this.query(x0, y0, x1, y1);
    let s = "";
    for (let i = 0; i < hits.length; i++) {
      if (i) s += " ";
      s += this.wordText(hits[i]!);
    }
    return s;
  }
}
