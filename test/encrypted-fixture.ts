/** Password-protected fixtures, built with node:crypto rather than src/codec — an encryptor that
 * shares primitives with the decryptor it tests proves the code is self-consistent, not correct.
 * (test/crypto.ts separately proves the portable primitives match node:crypto.)
 *
 * RC4 is the exception: OpenSSL 3 removed it from default builds, so the 20 lines live here,
 * written from the spec independently of src/codec/crypto.ts. */
import { createHash, createCipheriv } from "node:crypto";

const PAD = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

const md5 = (...parts: Buffer[]): Buffer => createHash("md5").update(Buffer.concat(parts)).digest();

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 0xff;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  const out = Buffer.alloc(data.length);
  let a = 0,
    b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + 1) & 0xff;
    b = (b + s[a]!) & 0xff;
    [s[a], s[b]] = [s[b]!, s[a]!];
    out[k] = data[k]! ^ s[(s[a]! + s[b]!) & 0xff]!;
  }
  return out;
}

function aesCbcNoPad(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const algo = key.length === 32 ? "aes-256-cbc" : "aes-128-cbc";
  const c = createCipheriv(algo, key, iv);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

const pad32 = (pwd: Buffer): Buffer =>
  Buffer.concat([pwd.subarray(0, 32), PAD.subarray(0, Math.max(0, 32 - pwd.length))]);

/** ISO 32000-2 Algorithm 2.B, written independently of src/codec/security.ts. */
function hash2B(pwd: Buffer, salt: Buffer, udata: Buffer): Buffer {
  let k: Buffer = createHash("sha256")
    .update(Buffer.concat([pwd, salt, udata]))
    .digest();
  for (let round = 0; ; round++) {
    const unit = Buffer.concat([pwd, k, udata]);
    const k1 = Buffer.concat(new Array<Buffer>(64).fill(unit));
    const e = aesCbcNoPad(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let i = 0; i < 16; i++) sum += e[i]!;
    const mod = sum % 3;
    k = createHash(mod === 0 ? "sha256" : mod === 1 ? "sha384" : "sha512")
      .update(e)
      .digest();
    if (round >= 63 && e[e.length - 1]! <= round - 31) break;
  }
  return k.subarray(0, 32);
}

/** Deterministic bytes so a failure reproduces. Not random; fixtures should not be. */
function fixed(n: number, seedByte: number): Buffer {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = (seedByte + i * 37) & 0xff;
  return out;
}

const hex = (b: Buffer): string => `<${b.toString("hex")}>`;

export interface EncryptedDocOpts {
  rev: 4 | 6; // R4 = V2 RC4-128 legacy derivation; R6 = V5 AES-256
  user: string;
  owner: string;
  /** /P value. Default -3904: everything restricted (no print, modify, copy, or fill). */
  p?: number;
}

/** A one-page encrypted document: a content stream saying "Secret text", and one text field
 * (/T "secret", /V "classified") so string decryption is exercised alongside streams. */
export function encryptedDoc(opts: EncryptedDocOpts): Uint8Array {
  const p = opts.p ?? -3904;
  const id = fixed(16, 0x11);
  // R2–R4 passwords are PDFDocEncoding (≈ latin-1); R5/R6 are UTF-8. Encoding them the same way
  // the reader will is what makes a non-ASCII password authenticate.
  const enc = opts.rev >= 5 ? ("utf8" as const) : ("latin1" as const);
  const userPwd = Buffer.from(opts.user, enc);
  const ownerPwd = Buffer.from(opts.owner, enc);

  let encDict: string;
  let encryptStream: (data: Buffer, num: number) => Buffer;
  let encryptString: (data: Buffer, num: number) => Buffer;

  if (opts.rev === 4) {
    // Algorithm 3: /O from the owner password.
    let ok = md5(pad32(ownerPwd));
    for (let i = 0; i < 50; i++) ok = md5(ok.subarray(0, 16));
    const rc4Key = ok.subarray(0, 16);
    let O = pad32(userPwd);
    for (let i = 0; i <= 19; i++) {
      const k2 = Buffer.from(rc4Key);
      for (let j = 0; j < k2.length; j++) k2[j] = k2[j]! ^ i;
      O = rc4(k2, O);
    }
    // Algorithm 2: the file key from the user password.
    const pBytes = Buffer.alloc(4);
    pBytes.writeInt32LE(p | 0);
    let k = md5(pad32(userPwd), O, pBytes, id);
    for (let i = 0; i < 50; i++) k = md5(k.subarray(0, 16));
    const fileKey = k.subarray(0, 16);
    // Algorithm 5: /U.
    let U = md5(PAD, id);
    for (let i = 0; i <= 19; i++) {
      const k2 = Buffer.from(fileKey);
      for (let j = 0; j < k2.length; j++) k2[j] = k2[j]! ^ i;
      U = rc4(k2, U);
    }
    U = Buffer.concat([U, Buffer.alloc(16)]);

    const objKey = (num: number): Buffer => {
      const ext = Buffer.from([num & 0xff, (num >> 8) & 0xff, (num >> 16) & 0xff, 0, 0]);
      return md5(fileKey, ext).subarray(0, 16);
    };
    encryptStream = (data, num) => rc4(objKey(num), data);
    encryptString = encryptStream;
    encDict = `<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${p} /O ${hex(O)} /U ${hex(U)} >>`;
  } else {
    const fileKey = fixed(32, 0x47);
    const vSaltU = fixed(8, 0x21),
      kSaltU = fixed(8, 0x59),
      vSaltO = fixed(8, 0x8d),
      kSaltO = fixed(8, 0xc3);
    const U = Buffer.concat([hash2B(userPwd, vSaltU, Buffer.alloc(0)), vSaltU, kSaltU]);
    const UE = aesCbcNoPad(hash2B(userPwd, kSaltU, Buffer.alloc(0)), Buffer.alloc(16), fileKey);
    const O = Buffer.concat([hash2B(ownerPwd, vSaltO, U), vSaltO, kSaltO]);
    const OE = aesCbcNoPad(hash2B(ownerPwd, kSaltO, U), Buffer.alloc(16), fileKey);
    // /Perms: P, 0xFFFFFFFF, 'T' (EncryptMetadata), "adb", 4 filler bytes — AES-ECB, no IV.
    const permsClear = Buffer.alloc(16);
    permsClear.writeInt32LE(p | 0, 0);
    permsClear.fill(0xff, 4, 8);
    permsClear.write("Tadb", 8, "latin1");
    const ecb = createCipheriv("aes-256-ecb", fileKey, null);
    ecb.setAutoPadding(false);
    const Perms = Buffer.concat([ecb.update(permsClear), ecb.final()]);

    let ivCounter = 0;
    const aesEncrypt = (data: Buffer): Buffer => {
      const iv = fixed(16, 0x60 + ++ivCounter); // unique per value, deterministic per build
      const padN = 16 - (data.length % 16);
      const padded = Buffer.concat([data, Buffer.alloc(padN, padN)]);
      return Buffer.concat([iv, aesCbcNoPad(fileKey, iv, padded)]);
    };
    encryptStream = (data) => aesEncrypt(data);
    encryptString = encryptStream;
    encDict =
      `<< /Filter /Standard /V 5 /R 6 /Length 256 /P ${p} ` +
      `/O ${hex(O)} /U ${hex(U)} /OE ${hex(OE)} /UE ${hex(UE)} /Perms ${hex(Perms)} ` +
      `/CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >> ` +
      `/StmF /StdCF /StrF /StdCF >>`;
  }

  const content = Buffer.from("BT /F1 12 Tf 50 700 Td (Secret text) Tj ET", "latin1");
  const contentEnc = encryptStream(content, 4);
  const fieldT = hex(encryptString(Buffer.from("secret", "latin1"), 6));
  const fieldV = hex(encryptString(Buffer.from("classified", "latin1"), 6));

  const bin = (b: Buffer): string => String.fromCharCode(...b);
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R " +
      "/Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >>",
    `<< /Length ${contentEnc.length} >>\nstream\n${bin(contentEnc)}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Type /Annot /Subtype /Widget /FT /Tx /T ${fieldT} /V ${fieldV} /Rect [50 50 200 70] >>`,
    encDict,
  ];

  let out = "%PDF-1.7\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefAt = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out +=
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 7 0 R ` +
    `/ID [${hex(id)} ${hex(id)}] >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0) & 0xff);
}
