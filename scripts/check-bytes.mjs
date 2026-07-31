/** Refuse control bytes in tracked text files.
 *
 * A raw 0x00 or 0x01 inside a string literal runs fine and reads fine in most editors, but it makes
 * git, grep and `file` classify the whole file as binary — so diffs stop rendering and searches
 * silently miss it. Two of these sat in test/ for months written as array-join sentinels where an
 * escape sequence was meant. Tab, newline and carriage return are the only control bytes allowed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const TEXT = /\.(ts|js|mjs|cjs|json|md|sh|yml|yaml)$/;
const ALLOWED = new Set([0x09, 0x0a, 0x0d]);

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter((f) => f && TEXT.test(f));

let bad = 0;
for (const file of files) {
  let buf;
  try {
    if (!statSync(file).isFile()) continue;
    buf = readFileSync(file);
  } catch {
    continue; // deleted or unreadable in this working tree
  }
  let line = 1;
  for (const byte of buf) {
    if (byte === 0x0a) line++;
    else if (byte < 0x20 && !ALLOWED.has(byte)) {
      console.error(
        `${file}:${line}: control byte 0x${byte.toString(16).padStart(2, "0")} ` +
          `— write it as an escape sequence instead`,
      );
      bad++;
      break; // one report per file is enough to send someone to it
    }
  }
}

if (bad > 0) {
  console.error(`\n${bad} file(s) contain raw control bytes.`);
  process.exit(1);
}
console.log(`no control bytes in ${files.length} tracked text files`);
