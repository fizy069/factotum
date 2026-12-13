/** Identifiers, password hashing, and AES-256-GCM secret storage. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { canonicalizeApprovalPayload } from "@personal-assistant/shared";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export function generateId(prefix?: string): string {
  const id = randomUUID();
  return prefix ? `${prefix}${id}` : id;
}

export function generateRandomToken(bytes = 32): string {
  const size = bytes > 0 ? bytes : 32;
  return randomBytes(size).toString("base64url");
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function hashApprovalPayload(payload: unknown): string {
  return sha256Hex(canonicalizeApprovalPayload(payload));
}

/**
 * Hashes `password` with scrypt and a random 16-byte salt.
 * Stored form: `scrypt$N$r$p$saltBase64$hashBase64`.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptKey(password, salt, SCRYPT_KEYLEN, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return [
    "scrypt",
    String(SCRYPT_N),
    String(SCRYPT_R),
    String(SCRYPT_P),
    salt.toString("base64"),
    derived.toString("base64"),
  ].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const n = readScryptInt(parts[1], 1 << 14, 1 << 17);
  const r = readScryptInt(parts[2], 8, 8);
  const p = readScryptInt(parts[3], 1, 1);
  const saltPart = parts[4];
  const hashPart = parts[5];
  if (n === null || r === null || p === null || saltPart === undefined || hashPart === undefined) {
    return false;
  }

  const salt = Buffer.from(saltPart, "base64");
  const expected = Buffer.from(hashPart, "base64");
  if (salt.length !== SALT_BYTES || expected.length !== SCRYPT_KEYLEN) return false;

  let derived: Buffer;
  try {
    derived = await scryptKey(password, salt, expected.length, n, r, p);
  } catch {
    return false;
  }
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/**
 * Encrypts `plaintext` with AES-256-GCM.
 * Ciphertext form: `iv:tag:data`, each component standard base64.
 */
export function encryptSecret(plaintext: string, key: Buffer): string {
  assertEncryptionKey(key);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${data.toString("base64")}`;
}

export function decryptSecret(ciphertext: string, key: Buffer): string {
  assertEncryptionKey(key);
  const match = /^([^:]+):([^:]+):([\s\S]*)$/.exec(ciphertext);
  if (!match) {
    throw new Error("Invalid ciphertext format.");
  }
  const ivPart = match[1];
  const tagPart = match[2];
  const dataPart = match[3];
  if (ivPart === undefined || tagPart === undefined || dataPart === undefined) {
    throw new Error("Invalid ciphertext format.");
  }

  const iv = Buffer.from(ivPart, "base64");
  const tag = Buffer.from(tagPart, "base64");
  const data = Buffer.from(dataPart, "base64");
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) {
    throw new Error("Invalid ciphertext format.");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

function assertEncryptionKey(key: Buffer): void {
  if (key.length !== 32) {
    throw new Error("Encryption key must be 32 bytes.");
  }
}

function readScryptInt(value: string | undefined, min: number, max: number): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function scryptKey(
  password: string,
  salt: Buffer,
  keylen: number,
  N: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (error, derived) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derived);
    });
  });
}
