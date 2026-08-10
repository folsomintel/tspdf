/** Hand-built font programs, for the embedded-font extraction paths. Each is the smallest file
 * that exercises one lookup chain; none contain glyph outlines, because extraction never reads
 * them. Built byte by byte from the specs, independent of src/text. */
import { Doc } from "./fixtures.ts";

const u16 = (out: number[], v: number): void => {
  out.push((v >> 8) & 0xff, v & 0xff);
};
const u32 = (out: number[], v: number): void => {
  out.push((v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
};
const bin = (b: number[] | Uint8Array): string => String.fromCharCode(...b);

// ---- TrueType -----------------------------------------------------------------------------------

interface CmapSpec {
  plat: number;
  enc: number;
  map: Record<number, number>; // code → gid
}

/** cmap format 4, one segment per code — wasteful and legal. */
function fmt4(map: Record<number, number>): number[] {
  const codes = Object.keys(map)
    .map(Number)
    .sort((a, b) => a - b);
  const segs = codes.map((c) => ({ code: c, delta: (map[c]! - c) & 0xffff }));
  segs.push({ code: 0xffff, delta: 1 }); // required terminator, maps 0xFFFF → 0
  const n = segs.length;
  const out: number[] = [];
  u16(out, 4);
  u16(out, 16 + n * 8); // length
  u16(out, 0); // language
  u16(out, n * 2); // segCountX2
  const log = Math.floor(Math.log2(n));
  u16(out, 2 ** log * 2);
  u16(out, log);
  u16(out, n * 2 - 2 ** log * 2);
  for (const s of segs) u16(out, s.code); // endCode
  u16(out, 0); // reservedPad
  for (const s of segs) u16(out, s.code); // startCode
  for (const s of segs) u16(out, s.delta); // idDelta
  for (let i = 0; i < n; i++) u16(out, 0); // idRangeOffset
  return out;
}

function cmapTable(cmaps: CmapSpec[]): number[] {
  const subtables = cmaps.map((c) => fmt4(c.map));
  const out: number[] = [];
  u16(out, 0);
  u16(out, cmaps.length);
  let off = 4 + cmaps.length * 8;
  for (let i = 0; i < cmaps.length; i++) {
    u16(out, cmaps[i]!.plat);
    u16(out, cmaps[i]!.enc);
    u32(out, off);
    off += subtables[i]!.length;
  }
  for (const st of subtables) out.push(...st);
  return out;
}

/** post format 2.0: gid 0 is .notdef, gids 1..n get the given custom names. */
function postTable(names: string[]): number[] {
  const out: number[] = [];
  u32(out, 0x00020000);
  for (let i = 0; i < 28; i++) out.push(0); // angle, underline, memory fields
  u16(out, names.length + 1);
  u16(out, 0); // gid 0 → standard index 0, ".notdef"
  for (let i = 0; i < names.length; i++) u16(out, 258 + i);
  for (const n of names) out.push(n.length, ...[...n].map((c) => c.charCodeAt(0)));
  return out;
}

/** Assemble an sfnt container around the given tables. */
export function ttf(cmaps: CmapSpec[], postNames?: string[]): Uint8Array {
  const tables: Array<[string, number[]]> = [["cmap", cmapTable(cmaps)]];
  if (postNames) tables.push(["post", postTable(postNames)]);
  const out: number[] = [];
  u32(out, 0x00010000);
  u16(out, tables.length);
  u16(out, 0);
  u16(out, 0);
  u16(out, 0); // search fields, unread
  let off = 12 + tables.length * 16;
  const bodies: number[][] = [];
  for (const [tag, body] of tables) {
    out.push(...[...tag].map((c) => c.charCodeAt(0)));
    u32(out, 0); // checksum, unread
    u32(out, off);
    u32(out, body.length);
    const padded = [...body];
    while (padded.length % 4) padded.push(0);
    bodies.push(padded);
    off += padded.length;
  }
  for (const b of bodies) out.push(...b);
  return Uint8Array.from(out);
}

// ---- CFF ----------------------------------------------------------------------------------------

function cffIndex(items: number[][]): number[] {
  const out: number[] = [];
  u16(out, items.length);
  if (items.length === 0) return out;
  out.push(1); // offSize 1
  let off = 1;
  out.push(off);
  for (const it of items) out.push((off += it.length));
  for (const it of items) out.push(...it);
  return out;
}

const int5 = (v: number): number[] => [
  29,
  (v >>> 24) & 0xff,
  (v >> 16) & 0xff,
  (v >> 8) & 0xff,
  v & 0xff,
];

/** A CFF font whose built-in encoding maps `code` to a glyph named by a custom string. */
export function cff(code: number, glyphName: string): Uint8Array {
  const nameIdx = cffIndex([["T".charCodeAt(0)]]);
  const strIdx = cffIndex([[...glyphName].map((c) => c.charCodeAt(0))]);
  const gsubrIdx = cffIndex([]);
  const charset = [0, 0x01, 0x87]; // format 0: gid 1 → SID 391, the first custom string
  const encoding = [0, 1, code]; // format 0: one code, selecting gid 1
  const charStrings = cffIndex([[14], [14]]); // two glyphs of `endchar`; only the count is read

  // The top dict uses fixed-width operands, so its size is independent of the offsets it holds
  // and one layout pass suffices.
  const topDict = (cs: number, enc: number, chs: number): number[] => [
    ...int5(cs),
    15,
    ...int5(enc),
    16,
    ...int5(chs),
    17,
  ];
  const topIdxLen = cffIndex([topDict(0, 0, 0)]).length;
  const header = [1, 0, 4, 1];
  const charsetAt = header.length + nameIdx.length + topIdxLen + strIdx.length + gsubrIdx.length;
  const encodingAt = charsetAt + charset.length;
  const charStringsAt = encodingAt + encoding.length;
  const topIdx = cffIndex([topDict(charsetAt, encodingAt, charStringsAt)]);
  return Uint8Array.from([
    ...header,
    ...nameIdx,
    ...topIdx,
    ...strIdx,
    ...gsubrIdx,
    ...charset,
    ...encoding,
    ...charStrings,
  ]);
}

// ---- Type1 --------------------------------------------------------------------------------------

/** The cleartext head of a Type1 font with a custom /Encoding; everything past eexec is junk. */
export function type1(code: number, glyphName: string): Uint8Array {
  const text =
    "%!PS-AdobeFont-1.0: Emb 001.001\n" +
    "/FontName /Emb def\n" +
    "/Encoding 256 array\n" +
    "0 1 255 {1 index exch /.notdef put} for\n" +
    `dup ${code} /${glyphName} put\n` +
    "readonly def\n" +
    "currentdict end\n" +
    "eexec\n" +
    "0123456789abcdef0123456789abcdef\n";
  return Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
}

// ---- documents ----------------------------------------------------------------------------------

/** One page showing `text` in a simple font whose program is embedded via `fileKey`. */
export function simpleFontDoc(
  subtype: "TrueType" | "Type1",
  fileKey: "FontFile" | "FontFile2" | "FontFile3",
  program: Uint8Array,
  text: string,
  opts: { flags?: number; encoding?: string } = {},
): Uint8Array {
  const d = new Doc();
  const sub = fileKey === "FontFile3" ? " /Subtype /Type1C" : "";
  const file = d.stream(`${sub}`, bin(program));
  const fd = d.add(
    `<< /Type /FontDescriptor /FontName /Emb /Flags ${opts.flags ?? 4} /${fileKey} ${file} 0 R >>`,
  );
  const font = d.add(
    `<< /Type /Font /Subtype /${subtype} /BaseFont /Emb ` +
      `${opts.encoding ? `/Encoding ${opts.encoding} ` : ""}/FontDescriptor ${fd} 0 R >>`,
  );
  return pageAround(d, font, `BT /F1 12 Tf 10 700 Td (${text}) Tj ET`);
}

/** Identity-H Type0 with no /ToUnicode; `cids` are shown as a hex string. */
export function type0Doc(program: Uint8Array, cids: number[]): Uint8Array {
  const d = new Doc();
  const file = d.stream("", bin(program));
  const fd = d.add(`<< /Type /FontDescriptor /FontName /Emb /Flags 4 /FontFile2 ${file} 0 R >>`);
  const df = d.add(
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Emb ` +
      `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
      `/FontDescriptor ${fd} 0 R /DW 500 /CIDToGIDMap /Identity >>`,
  );
  const font = d.add(
    `<< /Type /Font /Subtype /Type0 /BaseFont /Emb /Encoding /Identity-H ` +
      `/DescendantFonts [${df} 0 R] >>`,
  );
  const hex = cids.map((c) => c.toString(16).padStart(4, "0")).join("");
  return pageAround(d, font, `BT /F1 12 Tf 10 700 Td <${hex}> Tj ET`);
}

function pageAround(d: Doc, fontNum: number, content: string): Uint8Array {
  const contents = d.stream("", content);
  const pages = d.reserve();
  const page = d.add(
    `<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 612 792] /Contents ${contents} 0 R ` +
      `/Resources << /Font << /F1 ${fontNum} 0 R >> >> >>`,
  );
  d.fill(pages, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const cat = d.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  return d.build(cat);
}
