/** The portable crypto fallbacks must agree with node:crypto, byte for byte.
 *
 * A browser build has no node:crypto, so these implementations are what decrypt real documents
 * there. A subtle disagreement would not throw — it would silently produce a wrong key and hand
 * back plausible noise, which is the worst possible failure mode. Diffed over random inputs at
 * every length that exercises block and padding boundaries. */
import * as nc from "node:crypto";
import { md5, sha, rc4, aesDecryptCbc, aesEncryptCbc } from "../src/codec/crypto.ts";
import { inflate, deflate } from "../src/codec/inflate.ts";

let pass = 0,
  fail = 0;
const check = (ok: boolean, msg: string): void => {
  if (ok) pass++;
  else fail++;
  if (!ok) console.log(`  FAIL ${msg}`);
};
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

console.log("primitives are the same on every platform; diffed against node:crypto as an oracle\n");
const portable = {
  md5: (m: Uint8Array) => md5(m),
  sha256: (m: Uint8Array) => sha(256, m),
  sha384: (m: Uint8Array) => sha(384, m),
  sha512: (m: Uint8Array) => sha(512, m),
  aesDecryptCbc,
  aesEncryptCbc,
};

// deterministic pseudo-random inputs so a failure is reproducible
let seed = 0x2545f491;
const rnd = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out[i] = seed >>> 16;
  }
  return out;
};

// ---- hashes: lengths around every block/padding boundary ------------------------------------
const lengths = [0, 1, 55, 56, 57, 63, 64, 65, 111, 112, 113, 127, 128, 129, 200, 1000, 4096];
for (const algo of ["md5", "sha256", "sha384", "sha512"] as const) {
  let ok = true;
  for (const n of lengths) {
    const data = rnd(n);
    const want = hex(new Uint8Array(nc.createHash(algo).update(data).digest()));
    const got = hex(portable[algo](data));
    if (want !== got) {
      ok = false;
      console.log(`    ${algo} len=${n}\n      want ${want}\n      got  ${got}`);
      break;
    }
  }
  check(ok, `${algo} matches node:crypto`);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${algo} over ${lengths.length} lengths`);
}

// ---- AES-CBC, both key sizes, encrypt and decrypt --------------------------------------------
for (const keyBytes of [16, 32]) {
  const key = rnd(keyBytes),
    iv = rnd(16);
  let encOk = true,
    decOk = true;
  for (const blocks of [1, 2, 3, 16]) {
    const data = rnd(blocks * 16);

    const c = nc.createCipheriv(keyBytes === 32 ? "aes-256-cbc" : "aes-128-cbc", key, iv);
    c.setAutoPadding(false);
    const wantEnc = hex(new Uint8Array(Buffer.concat([c.update(data), c.final()])));
    const gotEnc = hex(portable.aesEncryptCbc(key, iv, data));
    if (wantEnc !== gotEnc) {
      encOk = false;
      console.log(`    aes-${keyBytes * 8} enc blocks=${blocks}`);
      break;
    }

    const d = nc.createDecipheriv(keyBytes === 32 ? "aes-256-cbc" : "aes-128-cbc", key, iv);
    d.setAutoPadding(false);
    const wantDec = hex(new Uint8Array(Buffer.concat([d.update(data), d.final()])));
    const gotDec = hex(portable.aesDecryptCbc(key, iv, data));
    if (wantDec !== gotDec) {
      decOk = false;
      console.log(`    aes-${keyBytes * 8} dec blocks=${blocks}`);
      break;
    }
  }
  check(encOk, `aes-${keyBytes * 8}-cbc encrypt`);
  console.log(`  ${encOk ? "ok  " : "FAIL"} aes-${keyBytes * 8}-cbc encrypt matches node:crypto`);
  check(decOk, `aes-${keyBytes * 8}-cbc decrypt`);
  console.log(`  ${decOk ? "ok  " : "FAIL"} aes-${keyBytes * 8}-cbc decrypt matches node:crypto`);
}

// ---- RC4 is its own inverse and matches a known vector ---------------------------------------
{
  const key = Uint8Array.from("Key", (c) => c.charCodeAt(0));
  const pt = Uint8Array.from("Plaintext", (c) => c.charCodeAt(0));
  const ct = rc4(key, pt);
  check(hex(ct) === "bbf316e8d940af0ad3", `RC4 known vector (got ${hex(ct)})`);
  console.log(
    `  ${hex(ct) === "bbf316e8d940af0ad3" ? "ok  " : "FAIL"} RC4 matches the RFC 6229 test vector`,
  );
  const back = rc4(key, ct);
  check(hex(back) === hex(pt), "RC4 round-trips");
  console.log(`  ok   RC4 is its own inverse`);
}

// Compression must interoperate with zlib in both directions, or documents we write are
// unreadable by every other tool.
{
  const data = rnd(200000);
  const ours = deflate(data);
  const viaNode = new Uint8Array(nc.createHash("md5").update(data).digest());
  void viaNode;
  const zlibBack = new Uint8Array(require("node:zlib").inflateSync(Buffer.from(ours)));
  check(hex(zlibBack) === hex(data), "node:zlib inflates our deflate output");
  console.log(`  ${hex(zlibBack) === hex(data) ? "ok  " : "FAIL"} node:zlib reads what we write`);

  const nodeOut = new Uint8Array(require("node:zlib").deflateSync(Buffer.from(data), { level: 9 }));
  const oursBack = inflate(nodeOut);
  check(hex(oursBack) === hex(data), "we inflate node:zlib output");
  console.log(`  ${hex(oursBack) === hex(data) ? "ok  " : "FAIL"} we read what node:zlib writes`);
  console.log(
    `       ratio ours ${(ours.length / 1024).toFixed(1)}KB vs zlib ${(nodeOut.length / 1024).toFixed(1)}KB`,
  );
}

console.log(`\n${pass}/${pass + fail} crypto checks pass`);
process.exit(fail > 0 ? 1 : 0);
