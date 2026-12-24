import crypto from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(crypto.scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_BYTES = 16;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

/**
 * Hashes a plaintext password with a unique random salt using Node.js crypto.scrypt.
 * Format: scrypt$<N>$<r>$<p>$<saltHex>$<derivedKeyHex>
 */
export async function hashPassword(password) {
    if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        throw new Error(
            `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`
        );
    }

    const salt = crypto.randomBytes(SALT_BYTES).toString("hex");
    const derivedKey = await scryptAsync(password, salt, KEY_LEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P
    });

    return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derivedKey.toString("hex")}`;
}

/**
 * Verifies a plaintext password against a stored scrypt hash using constant-time comparison.
 */
export async function verifyPassword(password, storedHash) {
    if (typeof password !== "string" || typeof storedHash !== "string" || password.length === 0) {
        return false;
    }

    const parts = storedHash.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") {
        return false;
    }

    const [, rawN, rawR, rawP, salt, expectedHex] = parts;
    const N = Number(rawN);
    const r = Number(rawR);
    const p = Number(rawP);

    if (
        !Number.isInteger(N) ||
        !Number.isInteger(r) ||
        !Number.isInteger(p) ||
        !salt ||
        !expectedHex ||
        expectedHex.length % 2 !== 0
    ) {
        return false;
    }

    let expectedBuf;
    try {
        expectedBuf = Buffer.from(expectedHex, "hex");
    } catch {
        return false;
    }

    if (expectedBuf.length === 0) {
        return false;
    }

    try {
        const derivedBuf = await scryptAsync(password, salt, expectedBuf.length, { N, r, p });
        if (derivedBuf.length !== expectedBuf.length) {
            return false;
        }
        return crypto.timingSafeEqual(derivedBuf, expectedBuf);
    } catch {
        return false;
    }
}
