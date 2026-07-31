/** Standard-14 font metrics.
 *
 * Only used as a fallback: a font that carries /Widths (or /W, for Type0) is measured from the
 * file, which is both correct and covers essentially every embedded font. These tables matter for
 * the non-embedded base-14 faces that AcroForm /DA strings name — /Helv, /Cour, /TiRo — where
 * there is no width array in the document at all.
 *
 * Canonical Adobe AFM values, 1/1000 em, codes 32–126. */

// laid out 16 per row so a reader can index into it by eye
// oxfmt-ignore
// oxfmt-ignore
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

// laid out 16 per row so a reader can index into it by eye
// oxfmt-ignore
// oxfmt-ignore
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

// laid out 16 per row so a reader can index into it by eye
// oxfmt-ignore
// oxfmt-ignore
const TIMES_ROMAN = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
];

// laid out 16 per row so a reader can index into it by eye
// oxfmt-ignore
// oxfmt-ignore
const TIMES_BOLD = [
  250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
  611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
  333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
  556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
];

export interface StdMetrics {
  widths: number[] | null; // null means fixed-pitch
  fixed: number;
  ascent: number;
  descent: number;
}

/** Match a /BaseFont or /DA font name to one of the base-14 faces. Names arrive in every shape:
 * "Helvetica", "Helv", "ABCDEF+Helvetica-Bold", "HelveticaLTStd-Bold", "Arial,Bold". */
export function standard14(name: string): StdMetrics {
  const plus = name.indexOf("+");
  const n = (plus >= 0 ? name.slice(plus + 1) : name).toLowerCase();
  const bold = n.includes("bold") || n.includes(",b");

  if (n.includes("courier") || n.startsWith("cour") || n.includes("mono")) {
    return { widths: null, fixed: 600, ascent: 0.629, descent: -0.157 };
  }
  if (n.includes("times") || n.startsWith("tiro") || n.includes("serif") || n.includes("roman")) {
    return { widths: bold ? TIMES_BOLD : TIMES_ROMAN, fixed: 0, ascent: 0.683, descent: -0.217 };
  }
  // Helvetica/Arial and everything unrecognised
  return { widths: bold ? HELVETICA_BOLD : HELVETICA, fixed: 0, ascent: 0.718, descent: -0.207 };
}

/** Width of one character in 1/1000 em under the given metrics. */
export function stdCharWidth(m: StdMetrics, code: number): number {
  if (!m.widths) return m.fixed;
  if (code >= 32 && code <= 126) return m.widths[code - 32]!;
  return m.widths[110 - 32]!; // width of 'n' — the honest middle, not a pretence at accuracy
}
