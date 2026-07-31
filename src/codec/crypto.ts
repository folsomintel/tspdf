/** Cryptographic primitives.
 *
 * One implementation everywhere, from audited zero-dependency libraries. WebCrypto cannot serve
 * here: it has neither MD5 nor RC4 — absent from the spec, not merely async — and PDF revisions
 * 2–4 derive an MD5 key *per object* inside a synchronous getter. Its SHA and AES return Promises,
 * which would force `resolve()` async and cascade through the entire lazy object graph.
 *
 * node:crypto was measured and dropped: it was 0.86x–1.69x against these on real documents, which
 * is not worth a second build target.
 *
 * Only RC4 lives here, because no maintained library ships it any more. Twenty lines, pinned to
 * the RFC 6229 vector in test/crypto.ts. */
import { md5 as nobleMd5 } from "@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { cbc } from "@noble/ciphers/aes.js";

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function md5(...parts: Uint8Array[]): Uint8Array {
  return nobleMd5(concatBytes(parts));
}

export function sha(bits: 256 | 384 | 512, ...parts: Uint8Array[]): Uint8Array {
  const d = concatBytes(parts);
  return bits === 256 ? sha256(d) : bits === 384 ? sha384(d) : sha512(d);
}

export function aesDecryptCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  return cbc(key, iv, { disablePadding: true }).decrypt(data);
}

export function aesEncryptCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  return cbc(key, iv, { disablePadding: true }).encrypt(data);
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("no secure random source available");
  }
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** RC4. Never available from a platform — OpenSSL dropped it and WebCrypto never had it. */
export function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 0xff;
    const t = s[i]!;
    s[i] = s[j]!;
    s[j] = t;
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]!) & 0xff;
    const t = s[i]!;
    s[i] = s[j]!;
    s[j] = t;
    out[k] = data[k]! ^ s[(s[i]! + s[j]!) & 0xff]!;
  }
  return out;
}
