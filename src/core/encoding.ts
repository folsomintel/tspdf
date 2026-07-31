/** PDFDocEncoding → Unicode (PDF 32000-1 Annex D.2).
 *
 * This is not Latin-1, and the difference is not academic: 0x90 is U+2019 (right single quote),
 * so every tooltip containing an apostrophe — "What's New", "Applicant's Name" — decodes wrong
 * under a Latin-1 assumption. 0xA0 is the Euro sign rather than NBSP for the same reason.
 *
 * A 256-entry Uint16Array makes decoding a table lookup per byte. */
export const PDF_DOC_ENCODING = /* @__PURE__ */ buildTable();

function buildTable(): Uint16Array {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) t[i] = i; // Latin-1 baseline

  // 0x18–0x1F: modifier letters, where Latin-1 has C0 controls
  // oxfmt-ignore
  const low = [0x02d8, 0x02c7, 0x02c6, 0x02d9, 0x02dd, 0x02db, 0x02da, 0x02dc];
  for (let i = 0; i < low.length; i++) t[0x18 + i] = low[i]!;

  // 0x80–0xA0: typographic punctuation and Latin Extended, where Latin-1 has C1 controls
  // oxfmt-ignore
  const high = [
    0x2022, 0x2020, 0x2021, 0x2026, 0x2014, 0x2013, 0x0192, 0x2044, // 80-87
    0x2039, 0x203a, 0x2212, 0x2030, 0x201e, 0x201c, 0x201d, 0x2018, // 88-8F
    0x2019, 0x201a, 0x2122, 0xfb01, 0xfb02, 0x0141, 0x0152, 0x0160, // 90-97
    0x0178, 0x017d, 0x0131, 0x0142, 0x0153, 0x0161, 0x017e, 0x0000, // 98-9F (9F undefined)
    0x20ac, // A0 euro, not NBSP
  ];
  for (let i = 0; i < high.length; i++) t[0x80 + i] = high[i]!;

  return t;
}

export function decodePdfDoc(b: Uint8Array, start = 0): string {
  let s = "";
  for (let i = start; i < b.length; i++) s += String.fromCharCode(PDF_DOC_ENCODING[b[i]!]!);
  return s;
}
