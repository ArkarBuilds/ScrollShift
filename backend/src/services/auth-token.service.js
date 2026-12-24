import crypto from "node:crypto";
import { AppError } from "../utils/app-error.js";
import {
    incrementUserTokenVersion,
    isTokenJtiRevoked,
    pruneExpiredRevokedTokens,
    revokeTokenJti
} from "../queries/auth-token.queries.js";

export const AUTH_TOKEN_SCOPES = Object.freeze({
    DASHBOARD: "dashboard",
    EXTENSION: "extension",
    COMPANION: "companion"
});

const VALID_SCOPES = new Set(Object.values(AUTH_TOKEN_SCOPES));
const TOKEN_ISSUER = "scrollshift";
const TOKEN_AUDIENCE = "scrollshift-api";
const DEFAULT_DASHBOARD_TTL_SEC = 24 * 60 * 60; // 24 hours
const DEFAULT_EXTENSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const DEFAULT_COMPANION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
// Renewal keeps a client signed in, but never beyond this long after it was first linked.
export const MAX_SESSION_AGE_SEC = 90 * 24 * 60 * 60;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const DEV_FALLBACK_SECRET = "scrollshift-dev-auth-token-secret-do-not-use-in-production";

function base64UrlEncode(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
    return buf
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

function base64UrlDecodeToBuffer(str) {
    if (typeof str !== "string" || !/^[A-Za-z0-9_-]+$/.test(str)) {
        return null;
    }
    const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

function resolveSigningKey(env = {}) {
    const explicit = String(env.AUTH_TOKEN_SECRET || "").trim();
    if (explicit) {
        return crypto.createHash("sha256").update(`auth-token:${explicit}`).digest();
    }

    if (env.NODE_ENV === "production") {
        throw new AppError("AUTH_TOKEN_SECRET must be configured in production.", {
            statusCode: 500,
            code: "AUTH_CONFIG_ERROR"
        });
    }

    const fallbackSeed =
        String(env.OAUTH_STATE_SECRET || "").trim() ||
        String(env.TOKEN_ENCRYPTION_KEY || "").trim() ||
        DEV_FALLBACK_SECRET;

    return crypto.createHash("sha256").update(`auth-token-dev:${fallbackSeed}`).digest();
}

function resolveScopeTtlSec(scope, env = {}) {
    if (scope === AUTH_TOKEN_SCOPES.EXTENSION) {
        return Number(env.EXTENSION_TOKEN_TTL_SEC) || DEFAULT_EXTENSION_TTL_SEC;
    }
    if (scope === AUTH_TOKEN_SCOPES.COMPANION) {
        return Number(env.COMPANION_TOKEN_TTL_SEC) || DEFAULT_COMPANION_TTL_SEC;
    }
    return Number(env.DASHBOARD_TOKEN_TTL_SEC) || DEFAULT_DASHBOARD_TTL_SEC;
}

/**
 * Signed HS256 JWT service with scope enforcement and PostgreSQL-backed revocation.
 * Uses Node's built-in `node:crypto` with zero external dependencies.
 */
export function createAuthTokenService({ env = {}, nowFn } = {}) {
    const getNowMs = () => (typeof nowFn === "function" ? Number(nowFn()) : Date.now());
    const signingKey = resolveSigningKey(env);
    let lastPruneMs = 0;

    async function maybePruneExpired(db) {
        const nowMs = getNowMs();
        if (nowMs - lastPruneMs < PRUNE_INTERVAL_MS) {
            return;
        }
        lastPruneMs = nowMs;
        await pruneExpiredRevokedTokens(db, { now: new Date(nowMs) }).catch(() => {});
    }

    function signSegment(signingInput) {
        return crypto.createHmac("sha256", signingKey).update(signingInput).digest();
    }

    return {
        issueAccessToken({
            userId,
            scope = AUTH_TOKEN_SCOPES.DASHBOARD,
            tokenVersion = 1,
            ttlSec,
            sessionStartedAt = null
        }) {
            if (!userId || typeof userId !== "string") {
                throw new AppError("Cannot issue auth token without a valid userId", {
                    statusCode: 500,
                    code: "AUTH_TOKEN_ISSUE_FAILED"
                });
            }
            if (!VALID_SCOPES.has(scope)) {
                throw new AppError(`Unsupported auth token scope: ${scope}`, {
                    statusCode: 500,
                    code: "AUTH_TOKEN_ISSUE_FAILED"
                });
            }

            const nowSec = Math.floor(getNowMs() / 1000);
            const resolvedTtl =
                Number.isInteger(ttlSec) && ttlSec > 0
                    ? ttlSec
                    : resolveScopeTtlSec(scope, env);
            const exp = nowSec + resolvedTtl;
            const jti = crypto.randomUUID();
            const tv = Number.isInteger(Number(tokenVersion)) && Number(tokenVersion) >= 1
                ? Number(tokenVersion)
                : 1;

            const headerSegment = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
            const payloadSegment = base64UrlEncode(
                JSON.stringify({
                    sub: userId,
                    iss: TOKEN_ISSUER,
                    aud: TOKEN_AUDIENCE,
                    scope,
                    tv,
                    jti,
                    iat: nowSec,
                    sst: sessionStartedAt ?? nowSec,
                    exp
                })
            );
            const signingInput = `${headerSegment}.${payloadSegment}`;
            const signatureSegment = base64UrlEncode(signSegment(signingInput));

            return {
                token: `${signingInput}.${signatureSegment}`,
                jti,
                scope,
                expiresAt: new Date(exp * 1000).toISOString()
            };
        },

        verifyAccessToken(rawToken) {
            if (typeof rawToken !== "string" || !rawToken.trim()) {
                throw new AppError("Authentication token is required", {
                    statusCode: 401,
                    code: "AUTHENTICATION_REQUIRED"
                });
            }

            const parts = rawToken.trim().split(".");
            if (parts.length !== 3) {
                throw new AppError("Invalid authentication token", {
                    statusCode: 401,
                    code: "INVALID_AUTH_TOKEN"
                });
            }

            const [headerSeg, payloadSeg, sigSeg] = parts;
            const headerBuf = base64UrlDecodeToBuffer(headerSeg);
            const payloadBuf = base64UrlDecodeToBuffer(payloadSeg);
            const providedSig = base64UrlDecodeToBuffer(sigSeg);

            if (!headerBuf || !payloadBuf || !providedSig) {
                throw new AppError("Invalid authentication token", {
                    statusCode: 401,
                    code: "INVALID_AUTH_TOKEN"
                });
            }

            let header;
            let payload;
            try {
                header = JSON.parse(headerBuf.toString("utf8"));
                payload = JSON.parse(payloadBuf.toString("utf8"));
            } catch {
                throw new AppError("Invalid authentication token", {
                    statusCode: 401,
                    code: "INVALID_AUTH_TOKEN"
                });
            }

            if (!header || header.alg !== "HS256" || header.typ !== "JWT") {
                throw new AppError("Invalid authentication token", {
                    statusCode: 401,
                    code: "INVALID_AUTH_TOKEN"
                });
            }

            const expectedSig = signSegment(`${headerSeg}.${payloadSeg}`);
            if (
                providedSig.length !== expectedSig.length ||
                !crypto.timingSafeEqual(providedSig, expectedSig)
            ) {
                throw new AppError("Invalid authentication token", {
                    statusCode: 401,
                    code: "INVALID_AUTH_TOKEN"
                });
            }

            if (
                !payload ||
                payload.iss !== TOKEN_ISSUER ||
                payload.aud !== TOKEN_AUDIENCE ||
                typeof payload.sub !== "string" ||
                !VALID_SCOPES.has(payload.scope) ||
                typeof payload.jti !== "string" ||
                !payload.jti ||
                !Number.isInteger(payload.tv) ||
                payload.tv < 1 ||
                !Number.isFinite(payload.exp)
            ) {
                throw new AppError("Invalid authentication token", {
                    statusCode: 401,
                    code: "INVALID_AUTH_TOKEN"
                });
            }

            const nowSec = Math.floor(getNowMs() / 1000);
            if (payload.exp <= nowSec) {
                throw new AppError("Authentication token has expired. Please sign in again.", {
                    statusCode: 401,
                    code: "TOKEN_EXPIRED"
                });
            }

            return {
                userId: payload.sub,
                scope: payload.scope,
                tokenVersion: payload.tv,
                jti: payload.jti,
                iat: payload.iat,
                sessionStartedAt: payload.sst ?? payload.iat,
                exp: payload.exp
            };
        },

        async isRevoked(db, jti) {
            await maybePruneExpired(db);
            return isTokenJtiRevoked(db, jti, { now: new Date(getNowMs()) });
        },

        async revokeToken(db, { jti, userId, exp }) {
            const expiresAt = new Date((Number(exp) || Math.floor(getNowMs() / 1000)) * 1000);
            await revokeTokenJti(db, { jti, userId, expiresAt });
            await pruneExpiredRevokedTokens(db, { now: new Date(getNowMs()) }).catch(() => {});
        },

        async revokeAllUserTokens(db, userId) {
            const updated = await incrementUserTokenVersion(db, userId);
            await pruneExpiredRevokedTokens(db, { now: new Date(getNowMs()) }).catch(() => {});
            return updated;
        }
    };
}
