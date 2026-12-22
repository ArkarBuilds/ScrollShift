import crypto from "node:crypto";
import { AppError } from "./app-error.js";

const ALGORITHM = "aes-256-gcm";
const FORMAT_VERSION = "v1";
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

/**
 * Validates and decodes an AES-256 encryption key from either:
 * - 64-character hex string (32 bytes), or
 * - base64 string decoding to exactly 32 bytes.
 */
export function parseEncryptionKey(rawKey) {
    if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
        throw new AppError("TOKEN_ENCRYPTION_KEY is not configured", {
            statusCode: 500,
            code: "INVALID_ENCRYPTION_KEY"
        });
    }

    const trimmed = rawKey.trim();

    if (HEX_KEY_PATTERN.test(trimmed)) {
        return Buffer.from(trimmed, "hex");
    }

    const base64Buffer = Buffer.from(trimmed, "base64");
    const roundTrip = base64Buffer.toString("base64");

    if (base64Buffer.length === KEY_LENGTH_BYTES && roundTrip === trimmed) {
        return base64Buffer;
    }

    throw new AppError(
        "TOKEN_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hex characters or valid base64",
        {
            statusCode: 500,
            code: "INVALID_ENCRYPTION_KEY"
        }
    );
}

export function isValidEncryptionKey(rawKey) {
    try {
        parseEncryptionKey(rawKey);
        return true;
    } catch {
        return false;
    }
}

/**
 * Encrypts a UTF-8 plaintext secret using AES-256-GCM.
 *
 * Stored format:
 *   v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>
 */
export function encryptSecret(plaintext, rawKey, { aad = null } = {}) {
    if (typeof plaintext !== "string" || plaintext.length === 0) {
        throw new AppError("Secret value to encrypt must be a non-empty string", {
            statusCode: 500,
            code: "CREDENTIAL_ENCRYPTION_FAILED"
        });
    }

    const key = parseEncryptionKey(rawKey);
    const iv = crypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH_BYTES
    });

    if (aad) {
        cipher.setAAD(Buffer.from(String(aad), "utf8"));
    }

    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return [
        FORMAT_VERSION,
        iv.toString("base64"),
        authTag.toString("base64"),
        ciphertext.toString("base64")
    ].join(":");
}

/**
 * Decrypts a `v1:<iv>:<authTag>:<ciphertext>` AES-256-GCM payload.
 * Throws a safe operational error on tampered, malformed, or wrong-key data.
 */
export function decryptSecret(encryptedPayload, rawKey, { aad = null } = {}) {
    const key = parseEncryptionKey(rawKey);

    if (typeof encryptedPayload !== "string") {
        throw new AppError("Stored credential payload is invalid", {
            statusCode: 500,
            code: "CREDENTIAL_DECRYPTION_FAILED"
        });
    }

    const parts = encryptedPayload.split(":");
    if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) {
        throw new AppError("Stored credential payload has an unsupported format", {
            statusCode: 500,
            code: "CREDENTIAL_DECRYPTION_FAILED"
        });
    }

    try {
        const iv = Buffer.from(parts[1], "base64");
        const authTag = Buffer.from(parts[2], "base64");
        const ciphertext = Buffer.from(parts[3], "base64");

        if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES || ciphertext.length === 0) {
            throw new Error("Invalid IV, authentication tag, or ciphertext length");
        }

        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
            authTagLength: AUTH_TAG_LENGTH_BYTES
        });

        if (aad) {
            decipher.setAAD(Buffer.from(String(aad), "utf8"));
        }

        decipher.setAuthTag(authTag);

        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return decrypted.toString("utf8");
    } catch {
        throw new AppError("Failed to decrypt stored OAuth credential", {
            statusCode: 500,
            code: "CREDENTIAL_DECRYPTION_FAILED"
        });
    }
}
