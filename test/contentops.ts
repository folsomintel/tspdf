/** Regressions for the content-stream grammar.
 *
 * Every case here failed when /DA was parsed with split(/\s+/) and content was built with
 * template literals. They are cheap to check and expensive to rediscover. */
import { parseDA } from "../src/form/appearance.ts";
import {
  ContentBuilder,
  fmtNumber,
  fmtName,
  fmtString,
  readOps,
  opNumber,
} from "../src/core/content-ops.ts";

let pass = 0,
  fail = 0;
const eq = (got: unknown, want: unknown, msg: string): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else {
    fail++;
    console.log(
      `  FAIL ${msg}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`,
    );
  }
};

console.log("/DA parsing");
{
  // The bug: `#20` was not decoded, so the name never matched the /DR key `F A` and the font
  // silently failed to resolve — wrong widths, wrong auto-sizing, no error anywhere.
  eq(parseDA("/F#20A 9 Tf 0 g").fontName.text, "F A", "#xx escapes in a font name are decoded");

  // The bug: `%` was not treated as a comment, so a commented-out /DA was applied.
  eq(parseDA("% /Helv 9 Tf 0 g").fontSize, 0, "a fully commented /DA yields defaults");
  eq(parseDA("%c\n/Helv 9 Tf 0 g").fontSize, 9, "a leading comment does not eat the real ops");

  // The bug: string contents were tokenized as operands.
  eq(parseDA("/Helv 9 Tf (0 1 0 rg) Tj").colorOps, "0 g", "colour ops inside a string are inert");

  eq(parseDA("0 g /Helv 9 Tf").fontSize, 9, "operator order does not matter");
  eq(parseDA("0 0 1 rg /Helv 0 Tf").colorOps, "0 0 1 rg", "rgb colour survives");
  eq(parseDA("/Helv 9 Tf 0.5 0.5 0.5 0 k").colorOps, "0.5 0.5 0.5 0 k", "cmyk colour survives");
  eq(parseDA("").fontName.text, "Helv", "an empty /DA falls back to Helvetica");
}

console.log("number formatting");
{
  // PDF has no exponent notation: String(1e-7) === "1e-7" is a syntax error in a content stream.
  eq(fmtNumber(1e-7), "0", "tiny magnitudes do not become exponent notation");
  eq(fmtNumber(0.0000001), "0", "…including via a literal");
  // toFixed goes exponential at 1e21, which would corrupt the stream; clamp instead of emitting
  // "1e+21" or collapsing to 0.
  eq(fmtNumber(1e21), "1000000000000000", "huge magnitudes clamp rather than go exponential");
  eq(fmtNumber(-1e21), "-1000000000000000", "…preserving sign");
  eq(/e/i.test(fmtNumber(1e300)), false, "no exponent notation ever reaches the output");
  eq(fmtNumber(-0), "0", "negative zero normalises");
  eq(fmtNumber(1.5), "1.5", "reals keep their value");
  eq(fmtNumber(3), "3", "integers stay integral");
  eq(fmtNumber(NaN), "0", "NaN is not emitted");
  eq(fmtNumber(1 / 3), "0.333333", "reals are bounded to six decimals");
}

console.log("escaping");
{
  eq(fmtName("F A"), "/F#20A", "a space in a name is escaped");
  eq(fmtName("a#b"), "/a#23b", "a literal # is escaped");
  eq(fmtName("Helv"), "/Helv", "an ordinary name is untouched");
  eq(fmtString("a(b)c"), "(a\\(b\\)c)", "parentheses are escaped");
  eq(fmtString("a\\b"), "(a\\\\b)", "backslash is escaped");
  eq(fmtString("tab\there"), "(tab\\011here)", "control bytes become octal");
}

console.log("builder round-trips through the reader");
{
  const s = new ContentBuilder()
    .save()
    .rect(1, 2, 3, 4)
    .clip()
    .beginText()
    .font("Helv", 9)
    .gray(0)
    .moveText(5, 6)
    .show("hi")
    .endText()
    .restore()
    .toString();
  const ops = readOps(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  eq(
    ops.map((o) => o.op),
    ["q", "re", "W", "n", "BT", "Tf", "g", "Td", "Tj", "ET", "Q"],
    "emitted operators parse back in order",
  );
  const tf = ops.find((o) => o.op === "Tf")!;
  eq(opNumber(tf.operands[tf.operands.length - 1]), 9, "the font size survives a round trip");
  eq(tf.operands.find((t) => t.name !== null)?.name?.text, "Helv", "the font name survives");
}

console.log(`\n${pass}/${pass + fail} content-grammar checks pass`);
process.exit(fail > 0 ? 1 : 0);
