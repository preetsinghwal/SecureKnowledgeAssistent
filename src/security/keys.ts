// Keys look like ska_<keyId:8>_<secret:40>. We store HMAC-SHA256(pepper, key) only. bcrypt isn't needed
// for long random keys and would slow down every request. The keyId part is public (it's what we log).
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const KEY_RE = /^ska_([A-Za-z0-9]{8})_([A-Za-z0-9]{40})$/;

const randomString = (n: number) => Array.from({ length: n }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

export function generateKey(): { keyId: string; key: string } {
  const keyId = randomString(8);
  return { keyId, key: `ska_${keyId}_${randomString(40)}` };
}

export function parseKeyId(fullKey: string | undefined | null): string | null {
  const m = KEY_RE.exec(fullKey ?? "");
  return m ? m[1] : null;
}

export function hashKey(fullKey: string, pepper: string): string {
  return createHmac("sha256", pepper).update(fullKey).digest("hex");
}

export function digestsMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Used when a keyId does not exist, so the unknown-key path does the same work. */
export const DUMMY_HASH = "0".repeat(64);
