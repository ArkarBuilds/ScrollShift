import crypto from "node:crypto";
import { AppError } from "../utils/app-error.js";

const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // unambiguous characters

function generateHumanCode() {
    const bytes = crypto.randomBytes(8);
    let raw = "";
    for (let i = 0; i < 8; i += 1) {
        raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizeCode(input) {
    return String(input || "")
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
}

/**
 * Manages short-lived, single-use pairing codes for securely connecting the
 * VS Code companion extension to an authenticated ScrollShift user account
 * (works for both email/password and Google Sign-In accounts).
 */
export function createCompanionPairingService({
    nowFn = () => Date.now(),
    ttlMs = DEFAULT_PAIRING_TTL_MS
} = {}) {
    const activeCodes = new Map(); // normalizedCode -> { userId, expiresAt }

    function pruneExpired(now) {
        for (const [key, entry] of activeCodes.entries()) {
            if (entry.expiresAt <= now) {
                activeCodes.delete(key);
            }
        }
    }

    function issuePairingCode(userId) {
        const now = nowFn();
        pruneExpired(now);

        // Replace any existing unused pairing code for the same user to avoid unbounded buildup.
        for (const [key, entry] of activeCodes.entries()) {
            if (entry.userId === userId) {
                activeCodes.delete(key);
            }
        }

        const displayCode = generateHumanCode();
        const key = normalizeCode(displayCode);
        const expiresAt = now + ttlMs;

        activeCodes.set(key, { userId, expiresAt });

        return {
            code: displayCode,
            expiresAt: new Date(expiresAt).toISOString(),
            vscodeUri: `vscode://scrollshift.scrollshift-companion/connect?code=${encodeURIComponent(displayCode)}`
        };
    }

    function consumePairingCode(rawCode) {
        const now = nowFn();
        pruneExpired(now);

        const key = normalizeCode(rawCode);
        if (!key || !activeCodes.has(key)) {
            throw new AppError(
                "Pairing code is invalid or has expired. Generate a new code from your ScrollShift Profile page.",
                {
                    statusCode: 401,
                    code: "INVALID_PAIRING_CODE"
                }
            );
        }

        const entry = activeCodes.get(key);
        activeCodes.delete(key);

        if (entry.expiresAt <= now) {
            throw new AppError(
                "Pairing code has expired. Generate a new code from your ScrollShift Profile page.",
                {
                    statusCode: 401,
                    code: "EXPIRED_PAIRING_CODE"
                }
            );
        }

        return { userId: entry.userId };
    }

    return {
        issuePairingCode,
        consumePairingCode
    };
}
