/** Bare CFF (FontFile3 /Type1C): the built-in encoding and charset, for fonts whose dictionary
 * carries neither /Differences nor /ToUnicode.
 *
 * Only naming is read — code → GID through the encoding, GID → SID through the charset, SID →
 * glyph name through the string index — never a charstring. CID-keyed fonts (a /ROS in the top
 * dict) return null: their charset maps to CIDs, which name nothing. */
import { glyphToUnicode } from "./glyphs.ts";

/** Appendix A. Entries past 390 come from the font's own string index. */
const STD_STRINGS = /* @__PURE__ */ (
  ".notdef space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft " +
  "parenright asterisk plus comma hyphen period slash zero one two three four five six seven " +
  "eight nine colon semicolon less equal greater question at A B C D E F G H I J K L M N O P Q " +
  "R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c " +
  "d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde exclamdown " +
  "cent sterling fraction yen florin section currency quotesingle quotedblleft guillemotleft " +
  "guilsinglleft guilsinglright fi fl endash dagger daggerdbl periodcentered paragraph bullet " +
  "quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand questiondown " +
  "grave acute circumflex tilde macron breve dotaccent dieresis ring cedilla hungarumlaut " +
  "ogonek caron emdash AE ordfeminine Lslash Oslash OE ordmasculine ae dotlessi lslash oslash " +
  "oe germandbls onesuperior logicalnot mu trademark Eth onehalf plusminus Thorn onequarter " +
  "divide brokenbar degree thorn threequarters twosuperior registered minus eth multiply " +
  "threesuperior copyright Aacute Acircumflex Adieresis Agrave Aring Atilde Ccedilla Eacute " +
  "Ecircumflex Edieresis Egrave Iacute Icircumflex Idieresis Igrave Ntilde Oacute Ocircumflex " +
  "Odieresis Ograve Otilde Scaron Uacute Ucircumflex Udieresis Ugrave Yacute Ydieresis Zcaron " +
  "aacute acircumflex adieresis agrave aring atilde ccedilla eacute ecircumflex edieresis " +
  "egrave iacute icircumflex idieresis igrave ntilde oacute ocircumflex odieresis ograve " +
  "otilde scaron uacute ucircumflex udieresis ugrave yacute ydieresis zcaron exclamsmall " +
  "Hungarumlautsmall dollaroldstyle dollarsuperior ampersandsmall Acutesmall parenleftsuperior " +
  "parenrightsuperior twodotenleader onedotenleader zerooldstyle oneoldstyle twooldstyle " +
  "threeoldstyle fouroldstyle fiveoldstyle sixoldstyle sevenoldstyle eightoldstyle " +
  "nineoldstyle commasuperior threequartersemdash periodsuperior questionsmall asuperior " +
  "bsuperior centsuperior dsuperior esuperior isuperior lsuperior msuperior nsuperior " +
  "osuperior rsuperior ssuperior tsuperior ff ffi ffl parenleftinferior parenrightinferior " +
  "Circumflexsmall hyphensuperior Gravesmall Asmall Bsmall Csmall Dsmall Esmall Fsmall Gsmall " +
  "Hsmall Ismall Jsmall Ksmall Lsmall Msmall Nsmall Osmall Psmall Qsmall Rsmall Ssmall Tsmall " +
  "Usmall Vsmall Wsmall Xsmall Ysmall Zsmall colonmonetary onefitted rupiah Tildesmall " +
  "exclamdownsmall centoldstyle Lslashsmall Scaronsmall Zcaronsmall Dieresissmall Brevesmall " +
  "Caronsmall Dotaccentsmall Macronsmall figuredash hypheninferior Ogoneksmall Ringsmall " +
  "Cedillasmall questiondownsmall oneeighth threeeighths fiveeighths seveneighths onethird " +
  "twothirds zerosuperior foursuperior fivesuperior sixsuperior sevensuperior eightsuperior " +
  "ninesuperior zeroinferior oneinferior twoinferior threeinferior fourinferior fiveinferior " +
  "sixinferior seveninferior eightinferior nineinferior centinferior dollarinferior " +
  "periodinferior commainferior Agravesmall Aacutesmall Acircumflexsmall Atildesmall " +
  "Adieresissmall Aringsmall AEsmall Ccedillasmall Egravesmall Eacutesmall Ecircumflexsmall " +
  "Edieresissmall Igravesmall Iacutesmall Icircumflexsmall Idieresissmall Ethsmall " +
  "Ntildesmall Ogravesmall Oacutesmall Ocircumflexsmall Otildesmall Odieresissmall OEsmall " +
  "Oslashsmall Ugravesmall Uacutesmall Ucircumflexsmall Udieresissmall Yacutesmall " +
  "Thornsmall Ydieresissmall 001.000 001.001 001.002 001.003 Black Bold Book Light Medium " +
  "Regular Roman Semibold"
).split(" ");

interface Index {
  count: number;
  /** Byte range of item i within the file. */
  item(i: number): [number, number];
  /** Offset of the first byte past the index. */
  end: number;
}

function readIndex(d: Uint8Array, at: number): Index {
  const count = (d[at]! << 8) | d[at + 1]!;
  if (count === 0) return { count: 0, item: () => [0, 0], end: at + 2 };
  const offSize = d[at + 2]!;
  if (offSize < 1 || offSize > 4) throw new RangeError("bad offSize");
  const offAt = at + 3;
  const dataAt = offAt + (count + 1) * offSize - 1;
  if (dataAt >= d.length) throw new RangeError("oob");
  const off = (i: number): number => {
    let v = 0;
    for (let b = 0; b < offSize; b++) v = (v << 8) | d[offAt + i * offSize + b]!;
    return v;
  };
  return {
    count,
    item: (i) => [dataAt + off(i), dataAt + off(i + 1)],
    end: dataAt + off(count),
  };
}

/** Built-in encoding as code → unicode, or null when the font defers to a predefined encoding
 * (the dictionary tables cover those) or is CID-keyed. */
export function parseCff(d: Uint8Array): Map<number, number> | null {
  if (d.length < 4 || d[0] !== 1) return null; // major version 1 only
  const hdrSize = d[2]!;

  const nameIndex = readIndex(d, hdrSize);
  const topIndex = readIndex(d, nameIndex.end);
  const stringIndex = readIndex(d, topIndex.end);
  if (topIndex.count < 1) return null;

  // -- top DICT: only three operators matter ---------------------------------------------------
  let charsetAt = 0,
    encodingAt = 0,
    charStringsAt = 0,
    cid = false;
  {
    const [s, e] = topIndex.item(0);
    if (e > d.length || s > e) return null;
    const operands: number[] = [];
    let p = s;
    while (p < e) {
      const b0 = d[p]!;
      if (b0 <= 21) {
        const op = b0 === 12 ? 1200 + d[++p]! : b0;
        if (op === 15) charsetAt = operands[operands.length - 1] ?? 0;
        else if (op === 16) encodingAt = operands[operands.length - 1] ?? 0;
        else if (op === 17) charStringsAt = operands[operands.length - 1] ?? 0;
        else if (op === 1230) cid = true; // /ROS
        operands.length = 0;
        p++;
      } else if (b0 >= 32 && b0 <= 246) {
        operands.push(b0 - 139);
        p++;
      } else if (b0 >= 247 && b0 <= 250) {
        operands.push((b0 - 247) * 256 + d[p + 1]! + 108);
        p += 2;
      } else if (b0 >= 251 && b0 <= 254) {
        operands.push(-(b0 - 251) * 256 - d[p + 1]! - 108);
        p += 2;
      } else if (b0 === 28) {
        operands.push((((d[p + 1]! << 8) | d[p + 2]!) << 16) >> 16);
        p += 3;
      } else if (b0 === 29) {
        operands.push((d[p + 1]! << 24) | (d[p + 2]! << 16) | (d[p + 3]! << 8) | d[p + 4]!);
        p += 5;
      } else if (b0 === 30) {
        // real number: nibbles until 0xf terminator; the value itself is never an offset we need
        operands.push(0);
        while (p < e && (d[++p]! & 0x0f) !== 0x0f && d[p]! >> 4 !== 0x0f) {
          /* consume */
        }
        p++;
      } else {
        return null; // reserved byte: bail rather than misparse
      }
    }
  }
  if (cid || charStringsAt <= 0 || encodingAt <= 1) return null; // 0/1 = predefined encodings

  const nGlyphs = readIndex(d, charStringsAt).count;
  if (nGlyphs === 0 || nGlyphs > 65535) return null;

  // -- charset: gid → SID ----------------------------------------------------------------------
  const sids = new Uint16Array(nGlyphs);
  if (charsetAt === 0) {
    for (let g = 0; g < nGlyphs; g++) sids[g] = g; // ISOAdobe: identity
  } else if (charsetAt === 1 || charsetAt === 2) {
    return null; // predefined expert charsets: no extraction value
  } else {
    const fmt = d[charsetAt]!;
    let p = charsetAt + 1,
      gid = 1; // gid 0 is .notdef, SID 0
    if (fmt === 0) {
      for (; gid < nGlyphs && p + 1 < d.length; gid++, p += 2) {
        sids[gid] = (d[p]! << 8) | d[p + 1]!;
      }
    } else if (fmt === 1 || fmt === 2) {
      const leftSize = fmt === 1 ? 1 : 2;
      while (gid < nGlyphs && p + 2 + leftSize <= d.length) {
        const first = (d[p]! << 8) | d[p + 1]!;
        const nLeft = fmt === 1 ? d[p + 2]! : (d[p + 2]! << 8) | d[p + 3]!;
        p += 2 + leftSize;
        for (let k = 0; k <= nLeft && gid < nGlyphs; k++) sids[gid++] = first + k;
      }
    } else {
      return null;
    }
  }

  const sidName = (sid: number): string | null => {
    if (sid < STD_STRINGS.length) return STD_STRINGS[sid]!;
    const i = sid - STD_STRINGS.length;
    if (i >= stringIndex.count) return null;
    const [s, e] = stringIndex.item(i);
    if (e > d.length || e - s > 127) return null;
    return String.fromCharCode(...d.subarray(s, e));
  };

  // -- encoding: code → gid → name → unicode ---------------------------------------------------
  const out = new Map<number, number>();
  const put = (code: number, gid: number): void => {
    if (code > 255 || gid <= 0 || gid >= nGlyphs) return;
    const name = sidName(sids[gid]!);
    const u = name ? glyphToUnicode(name) : -1;
    if (u >= 0) out.set(code, u);
  };

  const fmt = d[encodingAt]!;
  const kind = fmt & 0x7f;
  let supAt: number;
  if (kind === 0) {
    const nCodes = d[encodingAt + 1]!;
    for (let i = 0; i < nCodes && encodingAt + 2 + i < d.length; i++) {
      put(d[encodingAt + 2 + i]!, i + 1); // code[i] selects gid i+1
    }
    supAt = encodingAt + 2 + nCodes;
  } else if (kind === 1) {
    const nRanges = d[encodingAt + 1]!;
    let gid = 1;
    for (let i = 0; i < nRanges && encodingAt + 2 + i * 2 + 1 < d.length; i++) {
      const first = d[encodingAt + 2 + i * 2]!;
      const nLeft = d[encodingAt + 2 + i * 2 + 1]!;
      for (let k = 0; k <= nLeft; k++) put(first + k, gid++);
    }
    supAt = encodingAt + 2 + nRanges * 2;
  } else {
    return null;
  }

  if (fmt & 0x80) {
    // supplements: (code, SID) pairs naming glyphs directly
    const nSups = d[supAt] ?? 0;
    for (let i = 0; i < nSups && supAt + 1 + i * 3 + 2 < d.length; i++) {
      const code = d[supAt + 1 + i * 3]!;
      const sid = (d[supAt + 1 + i * 3 + 1]! << 8) | d[supAt + 1 + i * 3 + 2]!;
      const name = sidName(sid);
      const u = name ? glyphToUnicode(name) : -1;
      if (u >= 0) out.set(code, u);
    }
  }

  return out.size ? out : null;
}
