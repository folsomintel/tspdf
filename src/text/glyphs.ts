/** Simple-font encodings and glyph-name → Unicode.
 *
 * A simple font maps a byte to a glyph via an encoding; text extraction needs the reverse trip to
 * Unicode. Three routes, in the order the spec implies:
 *   1. /ToUnicode CMap, when present — authoritative, and most modern producers emit it
 *   2. the font's /Encoding base (Standard / WinAnsi / MacRoman) plus /Differences glyph names
 *   3. the raw byte, as a last resort
 *
 * The glyph list here is not the full 4000-entry AGL. It covers every name used by the three
 * standard encodings plus the common ligature/fraction names, which is what /Differences arrays in
 * real forms actually reference. `uniXXXX`/`uXXXX` and `gNN`/`cidNN` are handled algorithmically. */

/** Compact "name codepoint" pairs. Everything reachable from the standard encodings. */
const GLYPH_TABLE =
  "space 20|exclam 21|quotedbl 22|numbersign 23|dollar 24|percent 25|ampersand 26|quoteright 2019|" +
  "quotesingle 27|parenleft 28|parenright 29|asterisk 2a|plus 2b|comma 2c|hyphen 2d|period 2e|" +
  "slash 2f|zero 30|one 31|two 32|three 33|four 34|five 35|six 36|seven 37|eight 38|nine 39|" +
  "colon 3a|semicolon 3b|less 3c|equal 3d|greater 3e|question 3f|at 40|bracketleft 5b|" +
  "backslash 5c|bracketright 5d|asciicircum 5e|underscore 5f|quoteleft 2018|grave 60|" +
  "braceleft 7b|bar 7c|braceright 7d|asciitilde 7e|exclamdown a1|cent a2|sterling a3|" +
  "fraction 2044|yen a5|florin 192|section a7|currency a4|quotedblleft 201c|guillemotleft ab|" +
  "guilsinglleft 2039|guilsinglright 203a|fi fb01|fl fb02|endash 2013|dagger 2020|" +
  "daggerdbl 2021|periodcentered b7|paragraph b6|bullet 2022|quotesinglbase 201a|" +
  "quotedblbase 201e|quotedblright 201d|guillemotright bb|ellipsis 2026|perthousand 2030|" +
  "questiondown bf|acute b4|circumflex 2c6|tilde 2dc|macron af|breve 2d8|dotaccent 2d9|" +
  "dieresis a8|ring 2da|cedilla b8|hungarumlaut 2dd|ogonek 2db|caron 2c7|emdash 2014|" +
  "AE c6|ordfeminine aa|Lslash 141|Oslash d8|OE 152|ordmasculine ba|ae e6|dotlessi 131|" +
  "lslash 142|oslash f8|oe 153|germandbls df|onesuperior b9|logicalnot ac|mu b5|trademark 2122|" +
  "Eth d0|onehalf bd|plusminus b1|Thorn de|onequarter bc|divide f7|brokenbar a6|degree b0|" +
  "thorn fe|threequarters be|twosuperior b2|registered ae|minus 2212|eth f0|multiply d7|" +
  "threesuperior b3|copyright a9|Aacute c1|Acircumflex c2|Adieresis c4|Agrave c0|Aring c5|" +
  "Atilde c3|Ccedilla c7|Eacute c9|Ecircumflex ca|Edieresis cb|Egrave c8|Iacute cd|" +
  "Icircumflex ce|Idieresis cf|Igrave cc|Ntilde d1|Oacute d3|Ocircumflex d4|Odieresis d6|" +
  "Ograve d2|Otilde d5|Scaron 160|Uacute da|Ucircumflex db|Udieresis dc|Ugrave d9|Yacute dd|" +
  "Ydieresis 178|Zcaron 17d|aacute e1|acircumflex e2|adieresis e4|agrave e0|aring e5|atilde e3|" +
  "ccedilla e7|eacute e9|ecircumflex ea|edieresis eb|egrave e8|iacute ed|icircumflex ee|" +
  "idieresis ef|igrave ec|ntilde f1|oacute f3|ocircumflex f4|odieresis f6|ograve f2|otilde f5|" +
  "scaron 161|uacute fa|ucircumflex fb|udieresis fc|ugrave f9|yacute fd|ydieresis ff|zcaron 17e|" +
  "Euro 20ac|nbspace a0|hyphensoft ad";

const GLYPH_UNICODE = /* @__PURE__ */ buildGlyphMap();

function buildGlyphMap(): Map<string, number> {
  const m = new Map<string, number>();
  for (const pair of GLYPH_TABLE.split("|")) {
    const sp = pair.indexOf(" ");
    m.set(pair.slice(0, sp), parseInt(pair.slice(sp + 1), 16));
  }
  // A–Z and a–z map to themselves by name
  for (let c = 65; c <= 90; c++) m.set(String.fromCharCode(c), c);
  for (let c = 97; c <= 122; c++) m.set(String.fromCharCode(c), c);
  return m;
}

/** Glyph name → Unicode, or -1. */
export function glyphToUnicode(name: string): number {
  const hit = GLYPH_UNICODE.get(name);
  if (hit !== undefined) return hit;

  // uniXXXX (possibly several) and uXXXX[XX]
  if (name.startsWith("uni") && name.length >= 7) {
    const v = parseInt(name.slice(3, 7), 16);
    if (Number.isFinite(v)) return v;
  }
  if (name.startsWith("u") && name.length >= 5 && name.length <= 7) {
    const v = parseInt(name.slice(1), 16);
    if (Number.isFinite(v)) return v;
  }
  // Names like "gXX", "cidXX", "GXX" carry no Unicode meaning.
  // Trailing suffixes: "a.sc", "one.oldstyle" → try the stem.
  const dot = name.indexOf(".");
  if (dot > 0) return glyphToUnicode(name.slice(0, dot));
  return -1;
}

/** StandardEncoding, as code → glyph name. Sparse; unset codes are unmapped. */
const STANDARD_NAMES = /* @__PURE__ */ buildStandard();

function buildStandard(): (string | undefined)[] {
  const t: (string | undefined)[] = new Array(256);
  const ascii =
    "space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright " +
    "asterisk plus comma hyphen period slash zero one two three four five six seven eight nine " +
    "colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q R S T U V " +
    "W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c d e f g h " +
    "i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde";
  const names = ascii.split(" ");
  for (let i = 0; i < names.length; i++) t[32 + i] = names[i];

  const high: Record<number, string> = {
    0xa1: "exclamdown",
    0xa2: "cent",
    0xa3: "sterling",
    0xa4: "fraction",
    0xa5: "yen",
    0xa6: "florin",
    0xa7: "section",
    0xa8: "currency",
    0xa9: "quotesingle",
    0xaa: "quotedblleft",
    0xab: "guillemotleft",
    0xac: "guilsinglleft",
    0xad: "guilsinglright",
    0xae: "fi",
    0xaf: "fl",
    0xb1: "endash",
    0xb2: "dagger",
    0xb3: "daggerdbl",
    0xb4: "periodcentered",
    0xb6: "paragraph",
    0xb7: "bullet",
    0xb8: "quotesinglbase",
    0xb9: "quotedblbase",
    0xba: "quotedblright",
    0xbb: "guillemotright",
    0xbc: "ellipsis",
    0xbd: "perthousand",
    0xbf: "questiondown",
    0xc1: "grave",
    0xc2: "acute",
    0xc3: "circumflex",
    0xc4: "tilde",
    0xc5: "macron",
    0xc6: "breve",
    0xc7: "dotaccent",
    0xc8: "dieresis",
    0xca: "ring",
    0xcb: "cedilla",
    0xcd: "hungarumlaut",
    0xce: "ogonek",
    0xcf: "caron",
    0xd0: "emdash",
    0xe1: "AE",
    0xe3: "ordfeminine",
    0xe8: "Lslash",
    0xe9: "Oslash",
    0xea: "OE",
    0xeb: "ordmasculine",
    0xf1: "ae",
    0xf5: "dotlessi",
    0xf8: "lslash",
    0xf9: "oslash",
    0xfa: "oe",
    0xfb: "germandbls",
  };
  for (const k of Object.keys(high)) t[Number(k)] = high[Number(k)];
  return t;
}

/** WinAnsiEncoding as code → Unicode. Latin-1 except the CP1252 block at 0x80–0x9F. */
export const WIN_ANSI = /* @__PURE__ */ buildWinAnsi();

function buildWinAnsi(): Uint16Array {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) t[i] = i;
  // 8 per row, matching the 0x80..0x9F block
  // oxfmt-ignore
  const cp1252 = [
    0x20ac, 0x0000, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
    0x0152, 0x0000, 0x017d, 0x0000, 0x0000, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x0000, 0x017e, 0x0178,
  ];
  for (let i = 0; i < 32; i++) if (cp1252[i]) t[0x80 + i] = cp1252[i]!;
  return t;
}

/** MacRomanEncoding as code → Unicode. */
export const MAC_ROMAN = /* @__PURE__ */ buildMacRoman();

function buildMacRoman(): Uint16Array {
  const t = new Uint16Array(256);
  for (let i = 0; i < 128; i++) t[i] = i;
  // 8 per row, matching the 0x80..0xA0 layout
  // oxfmt-ignore
  // 8 per row, matching the MacRoman high half
  // oxfmt-ignore
  const high = [
    0x00c4, 0x00c5, 0x00c7, 0x00c9, 0x00d1, 0x00d6, 0x00dc, 0x00e1, 0x00e0, 0x00e2, 0x00e4, 0x00e3,
    0x00e5, 0x00e7, 0x00e9, 0x00e8, 0x00ea, 0x00eb, 0x00ed, 0x00ec, 0x00ee, 0x00ef, 0x00f1, 0x00f3,
    0x00f2, 0x00f4, 0x00f6, 0x00f5, 0x00fa, 0x00f9, 0x00fb, 0x00fc, 0x2020, 0x00b0, 0x00a2, 0x00a3,
    0x00a7, 0x2022, 0x00b6, 0x00df, 0x00ae, 0x00a9, 0x2122, 0x00b4, 0x00a8, 0x2260, 0x00c6, 0x00d8,
    0x221e, 0x00b1, 0x2264, 0x2265, 0x00a5, 0x00b5, 0x2202, 0x2211, 0x220f, 0x03c0, 0x222b, 0x00aa,
    0x00ba, 0x03a9, 0x00e6, 0x00f8, 0x00bf, 0x00a1, 0x00ac, 0x221a, 0x0192, 0x2248, 0x2206, 0x00ab,
    0x00bb, 0x2026, 0x00a0, 0x00c0, 0x00c3, 0x00d5, 0x0152, 0x0153, 0x2013, 0x2014, 0x201c, 0x201d,
    0x2018, 0x2019, 0x00f7, 0x25ca, 0x00ff, 0x0178, 0x2044, 0x20ac, 0x2039, 0x203a, 0xfb01, 0xfb02,
    0x2021, 0x00b7, 0x201a, 0x201e, 0x2030, 0x00c2, 0x00ca, 0x00c1, 0x00cb, 0x00c8, 0x00cd, 0x00ce,
    0x00cf, 0x00cc, 0x00d3, 0x00d4, 0xf8ff, 0x00d2, 0x00da, 0x00db, 0x00d9, 0x0131, 0x02c6, 0x02dc,
    0x00af, 0x02d8, 0x02d9, 0x02da, 0x00b8, 0x02dd, 0x02db, 0x02c7,
  ];
  for (let i = 0; i < 128; i++) t[128 + i] = high[i]!;
  return t;
}

/** StandardEncoding as code → Unicode, derived from its glyph names. */
export const STANDARD = /* @__PURE__ */ (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    const n = STANDARD_NAMES[i];
    const u = n ? glyphToUnicode(n) : -1;
    t[i] = u >= 0 ? u : 0;
  }
  return t;
})();

export function standardNameAt(code: number): string | undefined {
  return STANDARD_NAMES[code];
}
