/** Embedded font programs: the `cmap` and `post` tables of TrueType/OpenType files, and the
 * cleartext /Encoding of Type1 files.
 *
 * The font dictionary is supposed to carry everything extraction needs, and usually does. The
 * cases it does not — symbolic fonts with no /Encoding, subset fonts with no /ToUnicode — are the
 * main source of remaining extraction error, and the missing information sits inside the font
 * program the producer embedded anyway. Reading it needs no glyph outlines: `cmap` says which
 * code selects which glyph, its unicode subtable (read in reverse) and `post` say what a glyph
 * *is*.
 *
 * Everything here parses hostile input: every read is bounds-checked, every loop capped, and the
 * caller wraps the whole thing in try/catch and degrades to the dictionary tables. */
import { glyphToUnicode } from "./glyphs.ts";

/** The 258 standard Macintosh glyph names, referenced by `post` formats 1.0 and 2.0. */
const MAC_GLYPH_NAMES = /* @__PURE__ */ (
  ".notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand " +
  "quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three " +
  "four five six seven eight nine colon semicolon less equal greater question at A B C D E F G " +
  "H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum " +
  "underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar " +
  "braceright asciitilde Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute " +
  "agrave acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis " +
  "iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde " +
  "uacute ugrave ucircumflex udieresis dagger degree cent sterling section bullet paragraph " +
  "germandbls registered copyright trademark acute dieresis notequal AE Oslash infinity " +
  "plusminus lessequal greaterequal yen mu partialdiff summation product pi integral " +
  "ordfeminine ordmasculine Omega ae oslash questiondown exclamdown logicalnot radical florin " +
  "approxequal Delta guillemotleft guillemotright ellipsis nonbreakingspace Agrave Atilde " +
  "Otilde OE oe endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge " +
  "ydieresis Ydieresis fraction currency guilsinglleft guilsinglright fi fl daggerdbl " +
  "periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex Aacute " +
  "Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex apple Ograve " +
  "Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla " +
  "hungarumlaut ogonek caron Lslash lslash Scaron scaron Zcaron zcaron brokenbar Eth eth " +
  "Yacute yacute Thorn thorn minus multiply onesuperior twosuperior threesuperior onehalf " +
  "onequarter threequarters franc Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute " +
  "Ccaron ccaron dcroat"
).split(" ");

class Reader {
  readonly view: DataView;
  constructor(readonly data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  u8(o: number): number {
    if (o < 0 || o + 1 > this.data.length) throw new RangeError("oob");
    return this.view.getUint8(o);
  }
  u16(o: number): number {
    if (o < 0 || o + 2 > this.data.length) throw new RangeError("oob");
    return this.view.getUint16(o);
  }
  u32(o: number): number {
    if (o < 0 || o + 4 > this.data.length) throw new RangeError("oob");
    return this.view.getUint32(o);
  }
  tag(o: number): string {
    return String.fromCharCode(this.u8(o), this.u8(o + 1), this.u8(o + 2), this.u8(o + 3));
  }
}

/** One parsed cmap subtable, kept as a lookup plus an iterator over its mappings. */
interface Subtable {
  lookup(code: number): number;
  /** Visit every (code, gid) pair, capped by the format's own bounds. */
  each(fn: (code: number, gid: number) => void): void;
}

function parseSubtable(r: Reader, at: number): Subtable | null {
  const format = r.u16(at);
  if (format === 0) {
    return {
      lookup: (c) => (c >= 0 && c < 256 ? r.u8(at + 6 + c) : 0),
      each: (fn) => {
        for (let c = 0; c < 256; c++) {
          const g = r.u8(at + 6 + c);
          if (g) fn(c, g);
        }
      },
    };
  }
  if (format === 4) {
    const segX2 = r.u16(at + 6);
    const segs = segX2 >> 1;
    if (segs === 0 || segs > 0x8000) return null;
    const endAt = at + 14,
      startAt = endAt + segX2 + 2,
      deltaAt = startAt + segX2,
      rangeAt = deltaAt + segX2;
    const gidFor = (c: number, i: number): number => {
      const start = r.u16(startAt + i * 2);
      if (c < start) return 0;
      const ro = r.u16(rangeAt + i * 2);
      if (ro === 0) return (c + r.u16(deltaAt + i * 2)) & 0xffff;
      const gi = rangeAt + i * 2 + ro + (c - start) * 2;
      const g = gi + 2 <= r.data.length ? r.u16(gi) : 0;
      return g === 0 ? 0 : (g + r.u16(deltaAt + i * 2)) & 0xffff;
    };
    return {
      lookup: (c) => {
        if (c > 0xffff) return 0;
        // binary search over endCode
        let lo = 0,
          hi = segs - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (r.u16(endAt + mid * 2) < c) lo = mid + 1;
          else hi = mid;
        }
        return gidFor(c, lo);
      },
      each: (fn) => {
        // Global visit cap, like format 12's: segments may overlap, so per-segment bounds do
        // not compose — 8192 hostile full-BMP segments is half a billion visits otherwise.
        let visited = 0;
        for (let i = 0; i < segs && visited < 200_000; i++) {
          const start = r.u16(startAt + i * 2),
            end = r.u16(endAt + i * 2);
          if (end === 0xffff && start === 0xffff) continue;
          if (end < start) continue;
          for (let c = start; c <= end && visited < 200_000; c++, visited++) {
            const g = gidFor(c, i);
            if (g) fn(c, g);
          }
        }
      },
    };
  }
  if (format === 6) {
    const first = r.u16(at + 6),
      count = r.u16(at + 8);
    return {
      lookup: (c) => (c >= first && c < first + count ? r.u16(at + 10 + (c - first) * 2) : 0),
      each: (fn) => {
        for (let i = 0; i < count; i++) {
          const g = r.u16(at + 10 + i * 2);
          if (g) fn(first + i, g);
        }
      },
    };
  }
  if (format === 12) {
    const nGroups = Math.min(r.u32(at + 12), 200_000);
    return {
      lookup: (c) => {
        let lo = 0,
          hi = nGroups - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const gAt = at + 16 + mid * 12;
          const start = r.u32(gAt),
            end = r.u32(gAt + 4);
          if (c < start) hi = mid - 1;
          else if (c > end) lo = mid + 1;
          else return r.u32(gAt + 8) + (c - start);
        }
        return 0;
      },
      each: (fn) => {
        let emitted = 0;
        for (let i = 0; i < nGroups && emitted < 200_000; i++) {
          const gAt = at + 16 + i * 12;
          const start = r.u32(gAt),
            end = r.u32(gAt + 4),
            gid = r.u32(gAt + 8);
          if (end < start || end - start > 200_000) continue;
          for (let c = start; c <= end && emitted < 200_000; c++, emitted++) {
            fn(c, gid + (c - start));
          }
        }
      },
    };
  }
  return null;
}

export interface SfntMaps {
  /** Single-byte code → unicode, via the font's (3,0) symbol or (1,0) Mac cmap and then the
   * glyph's own identity. Null when the font has neither table. */
  codeUni: Map<number, number> | null;
  /** Glyph id → unicode: the unicode cmap read in reverse, with `post` names as fallback. */
  gidUni: Map<number, number> | null;
}

/** Parse a TrueType/OpenType font (any sfnt container, including TTC). */
export function parseSfnt(data: Uint8Array): SfntMaps | null {
  const r = new Reader(data);
  let base = 0;
  if (r.tag(0) === "ttcf") base = r.u32(12); // first font of the collection
  const version = r.tag(base);
  if (version !== "OTTO" && version !== "true" && r.u32(base) !== 0x00010000) return null;

  const numTables = Math.min(r.u16(base + 4), 4096);
  let cmapAt = -1,
    postAt = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = base + 12 + i * 16;
    const tag = r.tag(rec);
    if (tag === "cmap") cmapAt = r.u32(rec + 8);
    else if (tag === "post") postAt = r.u32(rec + 8);
  }
  if (cmapAt < 0 && postAt < 0) return null;

  // -- cmap: pick the unicode, symbol and mac subtables ----------------------------------------
  let uni: Subtable | null = null,
    symbol: Subtable | null = null,
    mac: Subtable | null = null;
  if (cmapAt >= 0) {
    const n = Math.min(r.u16(cmapAt + 2), 64);
    let uniScore = 0;
    for (let i = 0; i < n; i++) {
      const rec = cmapAt + 4 + i * 8;
      const plat = r.u16(rec),
        encId = r.u16(rec + 2),
        off = r.u32(rec + 4);
      let st: Subtable | null;
      try {
        st = parseSubtable(r, cmapAt + off);
      } catch {
        st = null;
      }
      if (!st) continue;
      // (3,10) full unicode beats (3,1) BMP beats (0,*)
      const score =
        plat === 3 && encId === 10 ? 3 : plat === 3 && encId === 1 ? 2 : plat === 0 ? 1 : 0;
      if (score > uniScore) {
        uni = st;
        uniScore = score;
      }
      if (plat === 3 && encId === 0) symbol = st;
      if (plat === 1 && encId === 0) mac = st;
    }
  }

  // -- gid → unicode: reverse the unicode cmap, then fill gaps from post -----------------------
  const gidUni = new Map<number, number>();
  if (uni) {
    try {
      uni.each((code, gid) => {
        if (!gidUni.has(gid)) gidUni.set(gid, code);
      });
    } catch {
      /* a truncated subtable keeps what it yielded */
    }
  }
  if (postAt >= 0) {
    try {
      for (const [gid, name] of postNames(r, postAt)) {
        if (gidUni.has(gid)) continue;
        const u = glyphToUnicode(name);
        if (u >= 0) gidUni.set(gid, u);
      }
    } catch {
      /* ignore */
    }
  }

  // -- code → unicode for simple symbolic fonts ------------------------------------------------
  let codeUni: Map<number, number> | null = null;
  const source = symbol ?? mac;
  if (source) {
    codeUni = new Map();
    for (let c = 0; c < 256; c++) {
      let gid = 0;
      try {
        // Symbol cmaps address the 0xF000 private-use block as often as the raw byte.
        gid = source.lookup(c) || source.lookup(0xf000 | c);
      } catch {
        continue;
      }
      if (!gid) continue;
      const u = gidUni.get(gid);
      if (u !== undefined) codeUni.set(c, u);
    }
    if (codeUni.size === 0) codeUni = null;
  }

  return { codeUni, gidUni: gidUni.size ? gidUni : null };
}

/** `post` table glyph names: format 1.0 is the Macintosh set verbatim, 2.0 extends it. */
function postNames(r: Reader, at: number): Array<[number, string]> {
  const version = r.u32(at);
  const out: Array<[number, string]> = [];
  if (version === 0x00010000) {
    for (let gid = 0; gid < 258; gid++) out.push([gid, MAC_GLYPH_NAMES[gid]!]);
    return out;
  }
  if (version !== 0x00020000) return out;
  const numGlyphs = Math.min(r.u16(at + 32), 65535);
  const custom: string[] = [];
  let p = at + 34 + numGlyphs * 2;
  while (p < r.data.length && custom.length < numGlyphs) {
    const len = r.u8(p);
    if (p + 1 + len > r.data.length) break;
    custom.push(String.fromCharCode(...r.data.subarray(p + 1, p + 1 + len)));
    p += 1 + len;
  }
  for (let gid = 0; gid < numGlyphs; gid++) {
    const idx = r.u16(at + 34 + gid * 2);
    const name = idx < 258 ? MAC_GLYPH_NAMES[idx] : custom[idx - 258];
    if (name) out.push([gid, name]);
  }
  return out;
}

/** Type1: the cleartext /Encoding array, `dup <code> /<name> put` per entry. Returns null for
 * `/Encoding StandardEncoding def` — the dictionary tables already cover that. */
export function parseType1(data: Uint8Array): Map<number, number> | null {
  // PFB segment header: 0x80 0x01, little-endian length. The cleartext is the first segment;
  // PFA files are already clear.
  let clear = data;
  if (data.length > 6 && data[0] === 0x80 && data[1] === 0x01) {
    const len = data[2]! | (data[3]! << 8) | (data[4]! << 16) | (data[5]! << 24);
    clear = data.subarray(6, Math.min(6 + len, data.length));
  }
  // Only the part before eexec is text; cap the scan so a huge font costs nothing.
  let end = clear.length;
  for (let i = 0; i + 5 <= clear.length && i < 65536; i++) {
    if (
      clear[i] === 0x65 &&
      clear[i + 1] === 0x65 &&
      clear[i + 2] === 0x78 &&
      clear[i + 3] === 0x65 &&
      clear[i + 4] === 0x63
    ) {
      end = i;
      break;
    }
  }
  let text = "";
  for (let i = 0; i < Math.min(end, 65536); i++) text += String.fromCharCode(clear[i]!);

  const encAt = text.indexOf("/Encoding");
  if (encAt < 0) return null;
  const tail = text.slice(encAt, encAt + 32768);
  if (/^\/Encoding\s+StandardEncoding\s+def/.test(tail)) return null;

  const out = new Map<number, number>();
  const re = /dup\s+(\d+)\s*\/([^\s/\][{}()<>]+)\s+put/g;
  for (const m of tail.matchAll(re)) {
    const code = Number(m[1]);
    if (code < 0 || code > 255) continue;
    const u = glyphToUnicode(m[2]!);
    if (u >= 0) out.set(code, u);
  }
  return out.size ? out : null;
}
