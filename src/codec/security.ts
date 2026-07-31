/** Standard security handler (PDF 32000-1 §7.6.3, plus the PDF 2.0 / Adobe ExtensionLevel 3
 * AESV3 revisions).
 *
 * Every USCIS form in the corpus is encrypted with an empty user password — a permissions lock,
 * not a confidentiality one — so a reader that ignores /Encrypt silently returns nothing for a
 * large slice of real government forms. The differential harness caught exactly that.
 *
 * Primitives are delegated: node:crypto for MD5/SHA-2/AES, which are native and constant-time-ish.
 * Only RC4 is implemented here, because OpenSSL no longer exposes it in default builds — and it is
 * twenty lines. */
import { md5, sha, rc4, aesDecryptCbc, aesEncryptCbc, randomBytes, concatBytes } from "./crypto.ts";
import { N, nameOf, type Name } from "../core/names.ts";
import { permissionsOf, type Permissions } from "../core/permissions.ts";
import { isDict, isName, isNum, isString, type PdfDict, type PdfValue } from "../core/objects.ts";

const nStdCF = /* @__PURE__ */ nameOf("StdCF");
const nStmF = /* @__PURE__ */ nameOf("StmF");
const nStrF = /* @__PURE__ */ nameOf("StrF");
const nCF = /* @__PURE__ */ nameOf("CF");
const nCFM = /* @__PURE__ */ nameOf("CFM");
const nV2 = /* @__PURE__ */ nameOf("V2");
const nAESV2 = /* @__PURE__ */ nameOf("AESV2");
const nAESV3 = /* @__PURE__ */ nameOf("AESV3");
const nNone = /* @__PURE__ */ nameOf("None");
const nO = /* @__PURE__ */ nameOf("O");
const nU = /* @__PURE__ */ nameOf("U");
const nUE = /* @__PURE__ */ nameOf("UE");
const nP = /* @__PURE__ */ nameOf("P");
const nR = /* @__PURE__ */ nameOf("R");
const nV = /* @__PURE__ */ nameOf("V");
const nEncryptMetadata = /* @__PURE__ */ nameOf("EncryptMetadata");

const PAD = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

const CFM_NONE = 0,
  CFM_RC4 = 1,
  CFM_AESV2 = 2,
  CFM_AESV3 = 3,
  /** A /CFM this build does not implement. Distinct from CFM_NONE, which means the producer
   * explicitly asked for no encryption: conflating the two made an unknown filter decode as
   * plaintext, silently handing back ciphertext as if it were content. */
  CFM_UNSUPPORTED = -1;

/** Algorithm 6, empty user password: regenerate /U from the file key and compare. */
function validateR2R4(key: Uint8Array, U: Uint8Array, idFirst: Uint8Array, r: number): boolean {
  if (r === 2) {
    const expect = rc4(key, PAD);
    return eqPrefix(expect, U, 32);
  }
  // R3/R4: MD5(PAD + ID), RC4 with the key, then 19 rounds with the key XOR the round number.
  let x = md5(PAD, idFirst);
  x = rc4(key, x);
  for (let i = 1; i <= 19; i++) {
    const k2 = new Uint8Array(key.length);
    for (let j = 0; j < key.length; j++) k2[j] = key[j]! ^ i;
    x = rc4(k2, x);
  }
  return eqPrefix(x, U, 16); // only the first 16 bytes are defined; the rest is arbitrary padding
}

/** Algorithm 11 (R5) / 2.A validation step (R6), empty user password. */
function validateR5R6(U: Uint8Array, r: number): boolean {
  if (U.length < 48) return false;
  const validationSalt = U.subarray(32, 40);
  const empty = new Uint8Array(0);
  const hash = r === 5 ? sha(256, empty, validationSalt) : hash2B(empty, validationSalt, empty);
  return eqPrefix(hash, U, 32);
}

function eqPrefix(a: Uint8Array, b: Uint8Array, n: number): boolean {
  if (a.length < n || b.length < n) return false;
  let diff = 0;
  for (let i = 0; i < n; i++) diff |= a[i]! ^ b[i]!; // constant-time-ish; no early exit
  return diff === 0;
}

/** Counts blocks whose PKCS#7 padding did not validate.
 *
 * PDF's AES-CBC carries no authentication tag, so a wrong key produces plausible-looking bytes
 * rather than an error — that is the spec's design, not something a reader can repair. What a
 * reader *can* do is notice: correct padding is a 1-in-256 accident, so a nonzero count is strong
 * evidence the key is wrong, and the caller deserves to be told rather than handed noise. */
function aesCbcDecrypt(key: Uint8Array, data: Uint8Array, onSuspect: () => void): Uint8Array {
  if (data.length <= 16) return new Uint8Array(0);
  const iv = data.subarray(0, 16);
  const body = data.subarray(16, data.length - ((data.length - 16) % 16));
  if (body.length === 0) return new Uint8Array(0);
  try {
    const out = aesDecryptCbc(key, iv, body);
    const pad = out[out.length - 1] ?? 0;
    if (pad < 1 || pad > 16 || pad > out.length) {
      onSuspect();
      return out;
    }
    for (let i = out.length - pad; i < out.length; i++) {
      if (out[i] !== pad) {
        onSuspect();
        return out;
      } // every padding byte must equal the count
    }
    return out.subarray(0, out.length - pad);
  } catch {
    onSuspect();
    return new Uint8Array(0);
  }
}

function aesEcbNoPadEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  return aesEncryptCbc(key, iv, data);
}

/** ISO 32000-2 Algorithm 2.B — the hardened hash used by revision 6. */
function hash2B(password: Uint8Array, salt: Uint8Array, udata: Uint8Array): Uint8Array {
  let k = sha(256, password, salt, udata);
  for (let round = 0; ; round++) {
    const k1Unit = concatBytes([password, k, udata]);
    const k1 = new Uint8Array(k1Unit.length * 64);
    for (let i = 0; i < 64; i++) k1.set(k1Unit, i * k1Unit.length);
    const e = aesEcbNoPadEncrypt(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let i = 0; i < 16; i++) sum += e[i]!;
    const mod = sum % 3;
    k = mod === 0 ? sha(256, e) : mod === 1 ? sha(384, e) : sha(512, e);
    if (round >= 63 && e[e.length - 1]! <= round - 31) break;
  }
  return k.subarray(0, 32);
}

export { permissionsOf, ALL_PERMISSIONS, type Permissions } from "../core/permissions.ts";

export class Decryptor {
  private readonly key: Uint8Array;
  readonly stmCfm: number;
  readonly strCfm: number;
  readonly revision: number;
  readonly permissions: Permissions;
  /** False when /EncryptMetadata is explicitly false: the document's metadata stream is then
   * stored in the clear even though everything else is encrypted. */
  readonly encryptMetadata: boolean;
  /** False when the empty user password does not authenticate against /U. */
  readonly passwordValid: boolean;
  /** Non-zero when AES blocks decrypted with invalid padding — almost certainly a wrong key. */
  suspectBlocks = 0;
  /** Cache of per-object keys — a form re-touches the same object's strings repeatedly. */
  private readonly objKeys = new Map<number, Uint8Array>();

  private constructor(
    key: Uint8Array,
    stmCfm: number,
    strCfm: number,
    revision: number,
    permissions: Permissions,
    passwordValid: boolean,
    encryptMetadata = true,
  ) {
    this.encryptMetadata = encryptMetadata;
    this.key = key;
    this.stmCfm = stmCfm;
    this.strCfm = strCfm;
    this.revision = revision;
    this.permissions = permissions;
    this.passwordValid = passwordValid;
  }

  /** Build from the /Encrypt dict, assuming an empty user password (the only case that appears in
   * unattended pipelines; a real API would take a password parameter here). Returns null when the
   * handler is one we do not implement, so the caller can degrade rather than crash. */
  static create(
    enc: PdfDict,
    idFirst: Uint8Array,
    resolve: (v: PdfValue | undefined) => PdfValue | undefined,
  ): Decryptor | null {
    const filter = resolve(enc.get(N.Filter));
    if (filter !== undefined && filter !== null && String(filter) !== "/Standard") return null;

    // Bind before guarding: a type predicate narrows a reference, not a fresh call result, so
    // testing `isNum(resolve(...))` could never narrow and each read resolved twice to satisfy it.
    const numAt = (k: Name, dflt: number): number => {
      const raw = resolve(enc.get(k));
      return isNum(raw) ? raw : dflt;
    };
    const v = numAt(nV, 0);
    const r = numAt(nR, 0);
    const lengthBits = numAt(N.Length, 40);
    const pRaw = numAt(nP, -1);
    const oStr = resolve(enc.get(nO));
    const uStr = resolve(enc.get(nU));
    if (!isString(oStr) || !isString(uStr)) return null;
    const O = oStr.bytes;
    const U = uStr.bytes;
    const encryptMetadata = resolve(enc.get(nEncryptMetadata)) !== false;

    // crypt filter selection (V4/V5); V1/V2 are implicitly RC4 for both streams and strings
    let stmCfm = CFM_RC4,
      strCfm = CFM_RC4;
    if (v >= 4) {
      const cf = resolve(enc.get(nCF));
      const pick = (which: PdfValue | undefined): number => {
        if (which === N.Identity || which === nNone || which === undefined) return CFM_NONE;
        if (!isDict(cf)) return CFM_NONE;
        if (!isName(which)) return CFM_NONE;
        const f = resolve(cf.get(which));
        if (!isDict(f)) return CFM_NONE;
        const cfm = resolve(f.get(nCFM));
        if (cfm === nAESV3) return CFM_AESV3;
        if (cfm === nAESV2) return CFM_AESV2;
        if (cfm === nV2) return CFM_RC4;
        if (cfm === nNone || cfm === undefined) return CFM_NONE;
        return CFM_UNSUPPORTED;
      };
      stmCfm = pick(resolve(enc.get(nStmF)) ?? nStdCF);
      strCfm = pick(resolve(enc.get(nStrF)) ?? nStdCF);
      // Fail closed: no handler at all is better than one that returns ciphertext as content.
      if (stmCfm === CFM_UNSUPPORTED || strCfm === CFM_UNSUPPORTED) return null;
    }

    let key: Uint8Array;
    if (r >= 5) {
      // Algorithm 2.A with an empty user password.
      const keySalt = U.subarray(40, 48);
      const empty = new Uint8Array(0);
      const intermediate = r === 5 ? sha(256, empty, keySalt) : hash2B(empty, keySalt, empty);
      const ue = resolve(enc.get(nUE));
      if (!isString(ue)) return null;
      try {
        // Algorithm 2.A: the file key is UE decrypted with the intermediate key, IV of zero.
        key = aesDecryptCbc(intermediate, new Uint8Array(16), ue.bytes.subarray(0, 32));
      } catch {
        return null;
      }
      if (v === 5) {
        stmCfm = stmCfm === CFM_NONE ? CFM_NONE : CFM_AESV3;
        strCfm = strCfm === CFM_NONE ? CFM_NONE : CFM_AESV3;
      }
    } else {
      // Algorithm 2, empty user password.
      const pBytes = new Uint8Array(4);
      new DataView(pBytes.buffer).setInt32(0, pRaw | 0, true);
      const parts: Uint8Array[] = [PAD, O.subarray(0, 32), pBytes, idFirst];
      if (r >= 4 && !encryptMetadata) parts.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
      let k = md5(...parts);
      const n = r === 2 ? 5 : Math.max(5, Math.min(16, lengthBits >> 3));
      if (r >= 3) for (let i = 0; i < 50; i++) k = md5(k.subarray(0, n));
      key = k.subarray(0, n);
    }

    // Algorithm 6 / 11: does the empty user password actually authenticate? Skipping this is why
    // a wrong password used to yield silent garbage instead of an error.
    const valid = r >= 5 ? validateR5R6(U, r) : validateR2R4(key, U, idFirst, r);

    return new Decryptor(key, stmCfm, strCfm, r, permissionsOf(pRaw | 0), valid, encryptMetadata);
  }

  private objKey(num: number, gen: number, aes: boolean): Uint8Array {
    if (this.revision >= 5) return this.key; // AESV3 uses the file key directly
    const cacheKey = num * 65536 + (gen & 0xffff) + (aes ? 0x40000000 : 0);
    const hit = this.objKeys.get(cacheKey);
    if (hit) return hit;
    const ext = new Uint8Array(aes ? 9 : 5);
    ext[0] = num & 0xff;
    ext[1] = (num >> 8) & 0xff;
    ext[2] = (num >> 16) & 0xff;
    ext[3] = gen & 0xff;
    ext[4] = (gen >> 8) & 0xff;
    if (aes) {
      ext[5] = 0x73;
      ext[6] = 0x41;
      ext[7] = 0x6c;
      ext[8] = 0x54;
    } // "sAlT"
    const k = md5(this.key, ext).subarray(0, Math.min(this.key.length + 5, 16));
    this.objKeys.set(cacheKey, k);
    return k;
  }

  private apply(cfm: number, data: Uint8Array, num: number, gen: number): Uint8Array {
    if (cfm === CFM_NONE || data.length === 0) return data;
    if (cfm === CFM_RC4) return rc4(this.objKey(num, gen, false), data);
    return aesCbcDecrypt(this.objKey(num, gen, true), data, () => {
      this.suspectBlocks++;
    });
  }

  decryptStream(data: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.stmCfm, data, num, gen);
  }

  decryptString(data: Uint8Array, num: number, gen: number): Uint8Array {
    return this.apply(this.strCfm, data, num, gen);
  }

  // ---- write side ---------------------------------------------------------------------------

  /** RC4 is its own inverse, so only the AES path needs a distinct implementation. A fresh random
   * IV is generated per value, as the spec requires — output is therefore not byte-reproducible
   * across runs for AES documents. */
  private applyEncrypt(cfm: number, data: Uint8Array, num: number, gen: number): Uint8Array {
    if (cfm === CFM_NONE || data.length === 0) return data;
    if (cfm === CFM_RC4) return rc4(this.objKey(num, gen, false), data);

    const key = this.objKey(num, gen, true);
    const iv = randomBytes(16);
    // PKCS#5 padding is applied here: the portable AES operates on whole blocks only, so padding
    // cannot be delegated to the cipher the way node:crypto's setAutoPadding does.
    const pad = 16 - (data.length % 16);
    const padded = new Uint8Array(data.length + pad);
    padded.set(data);
    padded.fill(pad, data.length);
    return concatBytes([iv, aesEncryptCbc(key, iv, padded)]);
  }

  encryptStream(data: Uint8Array, num: number, gen: number): Uint8Array {
    return this.applyEncrypt(this.stmCfm, data, num, gen);
  }

  encryptString(data: Uint8Array, num: number, gen: number): Uint8Array {
    return this.applyEncrypt(this.strCfm, data, num, gen);
  }
}
