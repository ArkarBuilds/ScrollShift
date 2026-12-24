import crypto from "node:crypto";
import { AppError } from "../utils/app-error.js";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v3/userinfo";

export const GOOGLE_CALENDAR_SCOPES = Object.freeze([
    "https://www.googleapis.com/auth/calendar.readonly"
]);

// Signing in asks for identity only. Calendar access is requested separately, when the user connects it.
export const GOOGLE_AUTH_SCOPES = Object.freeze(["openid", "email", "profile"]);
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

// Binds a flow to the browser that began it: only that browser holds the verifier behind the challenge.
export function matchesChallenge(verifier, challenge) {
    if (typeof verifier !== "string" || typeof challenge !== "string") return false;
    const actual = Buffer.from(crypto.createHash("sha256").update(verifier).digest("base64url"));
    const expected = Buffer.from(challenge);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_AUTH_HANDOFF_TTL_MS = 2 * 60 * 1000; // 2 minutes
const DEFAULT_PENDING_LINK_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_LINK_PASSWORD_ATTEMPTS = 5;

function deriveStateSigningKey(env) {
    if (env?.OAUTH_STATE_SECRET) {
        return crypto.createHash("sha256").update(env.OAUTH_STATE_SECRET, "utf8").digest();
    }

    if (env?.TOKEN_ENCRYPTION_KEY) {
        return crypto
            .createHash("sha256")
            .update(`oauth-state-signing:${env.TOKEN_ENCRYPTION_KEY}`, "utf8")
            .digest();
    }

    throw new AppError("OAuth state signing secret is not configured", {
        statusCode: 503,
        code: "OAUTH_NOT_CONFIGURED"
    });
}

function assertOAuthConfigured(env) {
    const missing = [];
    if (!env?.GOOGLE_CLIENT_ID) missing.push("GOOGLE_CLIENT_ID");
    if (!env?.GOOGLE_CLIENT_SECRET) missing.push("GOOGLE_CLIENT_SECRET");
    if (!env?.GOOGLE_REDIRECT_URI) missing.push("GOOGLE_REDIRECT_URI");
    if (!env?.TOKEN_ENCRYPTION_KEY) missing.push("TOKEN_ENCRYPTION_KEY");

    if (missing.length > 0) {
        throw new AppError(
            `Google Calendar OAuth is not fully configured. Missing: ${missing.join(", ")}`,
            {
                statusCode: 503,
                code: "OAUTH_NOT_CONFIGURED",
                details: { missing }
            }
        );
    }
}

async function parseJsonSafe(response) {
    try {
        return await response.json();
    } catch {
        return {};
    }
}

/**
 * Creates a Google OAuth 2.0 service instance with injectable `fetchImpl` and `nowFn`
 * so all token exchange, refresh, and CSRF state workflows are deterministically testable.
 */
export function createGoogleOAuthService({
    env,
    fetchImpl = globalThis.fetch,
    nowFn = () => Date.now(),
    stateTtlMs = DEFAULT_STATE_TTL_MS
} = {}) {
    // Active single-use nonces mapped to their expiration timestamp (ms)
    const pendingNonces = new Map();
    // Short-lived single-use codes for safe browser redirect handoff
    const pendingAuthCodes = new Map();
    // Server-side pending Google-to-password account link records (tokens never leave backend)
    const pendingLinks = new Map();

    function pruneExpiredMap(map, now) {
        for (const [key, entry] of map.entries()) {
            const exp = typeof entry === "number" ? entry : entry.expiresAt;
            if (exp <= now) {
                map.delete(key);
            }
        }
    }

    function pruneExpiredNonces(now) {
        pruneExpiredMap(pendingNonces, now);
        pruneExpiredMap(pendingAuthCodes, now);
        pruneExpiredMap(pendingLinks, now);
    }

    function validateReturnToUrl(rawReturnTo) {
        if (!rawReturnTo) {
            return null;
        }
        let parsed;
        try {
            parsed = new URL(rawReturnTo);
        } catch {
            throw new AppError("Invalid returnTo redirect URL", {
                statusCode: 400,
                code: "INVALID_RETURN_URL"
            });
        }

        if (env?.NODE_ENV === "production" && parsed.protocol !== "https:") {
            throw new AppError("returnTo URL must use HTTPS in production", {
                statusCode: 400,
                code: "INVALID_RETURN_URL"
            });
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new AppError("Invalid returnTo redirect URL protocol", {
                statusCode: 400,
                code: "INVALID_RETURN_URL"
            });
        }

        const allowedOrigins = new Set();
        if (env?.DASHBOARD_URL) {
            try {
                allowedOrigins.add(new URL(env.DASHBOARD_URL).origin);
            } catch {
                // ignore
            }
        }
        for (const origin of env?.CORS_ORIGINS || []) {
            if (origin !== "*") {
                allowedOrigins.add(origin);
            }
        }

        if (allowedOrigins.size === 0 || !allowedOrigins.has(parsed.origin)) {
            throw new AppError("returnTo URL origin is not allowed", {
                statusCode: 400,
                code: "INVALID_RETURN_URL"
            });
        }

        return parsed.toString();
    }

    function createStateToken(userId, { returnTo = null, mode = "calendar", challenge = null } = {}) {
        const key = deriveStateSigningKey(env);
        const now = nowFn();
        pruneExpiredNonces(now);

        const safeReturnTo = validateReturnToUrl(returnTo);
        const nonce = crypto.randomBytes(16).toString("hex");
        const exp = now + stateTtlMs;
        pendingNonces.set(nonce, exp);

        const payloadObj = { mode, nonce, iat: now, exp };
        if (userId) {
            payloadObj.uid = userId;
        }
        if (safeReturnTo) {
            payloadObj.ret = safeReturnTo;
        }
        if (challenge) {
            payloadObj.ch = challenge;
        }

        const payload = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");

        const signature = crypto
            .createHmac("sha256", key)
            .update(payload, "utf8")
            .digest("base64url");

        return {
            state: `${payload}.${signature}`,
            expiresAt: new Date(exp).toISOString()
        };
    }

    function verifyAndConsumeStateToken(state) {
        if (typeof state !== "string" || !state.includes(".")) {
            throw new AppError("Invalid or missing OAuth state parameter", {
                statusCode: 400,
                code: "INVALID_OAUTH_STATE"
            });
        }

        const parts = state.split(".");
        if (parts.length !== 2) {
            throw new AppError("Malformed OAuth state parameter", {
                statusCode: 400,
                code: "INVALID_OAUTH_STATE"
            });
        }

        const [payload, receivedSig] = parts;
        const key = deriveStateSigningKey(env);
        const expectedSig = crypto
            .createHmac("sha256", key)
            .update(payload, "utf8")
            .digest("base64url");

        const receivedBuf = Buffer.from(receivedSig, "utf8");
        const expectedBuf = Buffer.from(expectedSig, "utf8");

        if (
            receivedBuf.length !== expectedBuf.length ||
            !crypto.timingSafeEqual(receivedBuf, expectedBuf)
        ) {
            throw new AppError("OAuth state signature verification failed", {
                statusCode: 400,
                code: "INVALID_OAUTH_STATE"
            });
        }

        let decoded;
        try {
            decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        } catch {
            throw new AppError("OAuth state payload could not be decoded", {
                statusCode: 400,
                code: "INVALID_OAUTH_STATE"
            });
        }

        const now = nowFn();
        pruneExpiredNonces(now);

        const mode = decoded?.mode === "auth" ? "auth" : "calendar";
        const hasValidIdentity = mode === "auth" || Boolean(decoded?.uid);

        if (!hasValidIdentity || !decoded?.nonce || typeof decoded.exp !== "number" || decoded.exp <= now) {
            throw new AppError("OAuth state parameter has expired", {
                statusCode: 400,
                code: "EXPIRED_OAUTH_STATE"
            });
        }

        if (!pendingNonces.has(decoded.nonce)) {
            throw new AppError("OAuth state has already been used or is unrecognized", {
                statusCode: 400,
                code: "INVALID_OAUTH_STATE"
            });
        }

        // Enforce single-use CSRF protection
        pendingNonces.delete(decoded.nonce);

        return {
            mode,
            userId: decoded.uid || null,
            returnTo: decoded.ret || null,
            challenge: decoded.ch || null,
            issuedAt: decoded.iat,
            expiresAt: decoded.exp
        };
    }

    function buildAuthorizationUrl({ userId, scopes = GOOGLE_CALENDAR_SCOPES, returnTo = null, challenge = null }) {
        assertOAuthConfigured(env);

        if (!userId) {
            throw new AppError("Application userId is required to initiate Google OAuth", {
                statusCode: 400,
                code: "USER_ID_REQUIRED"
            });
        }

        const { state, expiresAt } = createStateToken(userId, { returnTo, mode: "calendar", challenge });
        const url = new URL(GOOGLE_AUTH_ENDPOINT);

        url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
        url.searchParams.set("redirect_uri", env.GOOGLE_REDIRECT_URI);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("scope", scopes.join(" "));
        url.searchParams.set("access_type", "offline");
        url.searchParams.set("prompt", "consent");
        url.searchParams.set("include_granted_scopes", "true");
        url.searchParams.set("state", state);

        return {
            authorizationUrl: url.toString(),
            state,
            stateExpiresAt: expiresAt,
            scopes
        };
    }

    function buildAuthAuthorizationUrl({ scopes = GOOGLE_AUTH_SCOPES, returnTo = null, challenge = null } = {}) {
        assertOAuthConfigured(env);

        const { state, expiresAt } = createStateToken(null, { returnTo, mode: "auth", challenge });
        const url = new URL(GOOGLE_AUTH_ENDPOINT);

        url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
        url.searchParams.set("redirect_uri", env.GOOGLE_REDIRECT_URI);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("scope", scopes.join(" "));
        url.searchParams.set("prompt", "select_account");
        url.searchParams.set("state", state);

        return {
            authorizationUrl: url.toString(),
            state,
            stateExpiresAt: expiresAt,
            scopes
        };
    }

    async function revokeToken({ token }) {
        const response = await fetchImpl(GOOGLE_REVOKE_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token }).toString()
        });
        return Boolean(response?.ok);
    }

    async function fetchGoogleUserProfile({ accessToken }) {
        if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
            throw new AppError("Google access token is required to verify identity", {
                statusCode: 400,
                code: "INVALID_ACCESS_TOKEN"
            });
        }

        let response;
        try {
            response = await fetchImpl(GOOGLE_USERINFO_ENDPOINT, {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    Accept: "application/json"
                }
            });
        } catch {
            throw new AppError("Network failure while retrieving Google account profile", {
                statusCode: 502,
                code: "GOOGLE_API_NETWORK_ERROR"
            });
        }

        const data = await parseJsonSafe(response);

        if (!response.ok) {
            throw new AppError("Failed to verify Google account identity", {
                statusCode: response.status >= 500 ? 502 : 401,
                code: "GOOGLE_USERINFO_FAILED",
                details: { status: response.status }
            });
        }

        const sub = typeof data.sub === "string" ? data.sub.trim() : "";
        const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
        const emailVerified = data.email_verified === true || data.email_verified === "true";

        if (!sub || !email) {
            throw new AppError("Google did not return an account identifier and email address", {
                statusCode: 502,
                code: "GOOGLE_USERINFO_INCOMPLETE"
            });
        }

        if (!emailVerified) {
            throw new AppError(
                "Your Google account email address must be verified before signing in.",
                {
                    statusCode: 400,
                    code: "GOOGLE_EMAIL_UNVERIFIED"
                }
            );
        }

        return {
            sub,
            email,
            emailVerified: true,
            name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : null
        };
    }

    function createAuthHandoffCode(payload) {
        const now = nowFn();
        pruneExpiredNonces(now);

        const code = crypto.randomBytes(24).toString("base64url");
        pendingAuthCodes.set(code, {
            payload,
            expiresAt: now + DEFAULT_AUTH_HANDOFF_TTL_MS
        });
        return code;
    }

    function consumeAuthHandoffCode(code) {
        const now = nowFn();
        pruneExpiredNonces(now);

        if (typeof code !== "string" || !pendingAuthCodes.has(code)) {
            throw new AppError("Google sign-in code is invalid or has expired. Please try again.", {
                statusCode: 401,
                code: "INVALID_AUTH_CODE"
            });
        }

        const entry = pendingAuthCodes.get(code);
        pendingAuthCodes.delete(code);

        if (entry.expiresAt <= now) {
            throw new AppError("Google sign-in code has expired. Please try again.", {
                statusCode: 401,
                code: "EXPIRED_AUTH_CODE"
            });
        }

        return entry.payload;
    }

    function createPendingLinkToken(payload) {
        const now = nowFn();
        pruneExpiredNonces(now);

        const token = crypto.randomBytes(24).toString("base64url");
        pendingLinks.set(token, {
            payload,
            attempts: 0,
            expiresAt: now + DEFAULT_PENDING_LINK_TTL_MS
        });
        return token;
    }

    function peekPendingLinkToken(token) {
        const now = nowFn();
        pruneExpiredNonces(now);

        if (typeof token !== "string" || !pendingLinks.has(token)) {
            throw new AppError(
                "Account linking session has expired or is invalid. Please click Continue with Google again.",
                {
                    statusCode: 401,
                    code: "INVALID_LINK_TOKEN"
                }
            );
        }

        const entry = pendingLinks.get(token);
        if (entry.expiresAt <= now) {
            pendingLinks.delete(token);
            throw new AppError(
                "Account linking session has expired. Please click Continue with Google again.",
                {
                    statusCode: 401,
                    code: "EXPIRED_LINK_TOKEN"
                }
            );
        }

        return entry.payload;
    }

    function recordFailedLinkAttempt(token) {
        const entry = pendingLinks.get(token);
        if (!entry) {
            return;
        }
        entry.attempts += 1;
        if (entry.attempts >= MAX_LINK_PASSWORD_ATTEMPTS) {
            pendingLinks.delete(token);
        }
    }

    function consumePendingLinkToken(token) {
        const payload = peekPendingLinkToken(token);
        pendingLinks.delete(token);
        return payload;
    }

    async function postTokenRequest(params, { mode }) {
        assertOAuthConfigured(env);

        let response;
        try {
            response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    Accept: "application/json"
                },
                body: new URLSearchParams(params).toString()
            });
        } catch {
            throw new AppError("Network failure while contacting Google OAuth token endpoint", {
                statusCode: 502,
                code: "GOOGLE_API_NETWORK_ERROR"
            });
        }

        const data = await parseJsonSafe(response);

        if (!response.ok) {
            const googleError = typeof data.error === "string" ? data.error : "unknown_error";
            const googleDescription =
                typeof data.error_description === "string" ? data.error_description : null;

            if (response.status === 429) {
                throw new AppError("Google OAuth rate limit exceeded. Please retry later.", {
                    statusCode: 429,
                    code: "GOOGLE_API_RATE_LIMITED"
                });
            }

            if (mode === "refresh" && (googleError === "invalid_grant" || response.status === 401)) {
                throw new AppError(
                    "Google Calendar refresh token is invalid or revoked. Please reconnect your Google account.",
                    {
                        statusCode: 401,
                        code: "GOOGLE_TOKEN_REVOKED",
                        details: { googleError }
                    }
                );
            }

            if (mode === "exchange" && (googleError === "invalid_grant" || response.status === 400)) {
                throw new AppError(
                    googleDescription || "Google OAuth authorization code is invalid or expired",
                    {
                        statusCode: 400,
                        code: "INVALID_OAUTH_CODE",
                        details: { googleError }
                    }
                );
            }

            throw new AppError("Google OAuth request failed", {
                statusCode: response.status >= 500 ? 502 : 400,
                code: "GOOGLE_OAUTH_ERROR",
                details: { status: response.status, googleError }
            });
        }

        if (typeof data.access_token !== "string" || data.access_token.length === 0) {
            throw new AppError("Google OAuth response did not include an access token", {
                statusCode: 502,
                code: "GOOGLE_OAUTH_INVALID_RESPONSE"
            });
        }

        const expiresInSec = Number(data.expires_in);
        const safeExpiresInSec = Number.isFinite(expiresInSec) && expiresInSec > 0 ? expiresInSec : 3600;
        const tokenExpiry = new Date(nowFn() + safeExpiresInSec * 1000).toISOString();

        return {
            accessToken: data.access_token,
            refreshToken: typeof data.refresh_token === "string" && data.refresh_token.length > 0
                ? data.refresh_token
                : null,
            expiresIn: safeExpiresInSec,
            tokenExpiry,
            scope: typeof data.scope === "string" && data.scope.trim().length > 0
                ? data.scope.trim()
                : GOOGLE_CALENDAR_SCOPES.join(" ")
        };
    }

    async function exchangeCodeForTokens({ code }) {
        if (typeof code !== "string" || code.trim().length === 0) {
            throw new AppError("Authorization code is required", {
                statusCode: 400,
                code: "INVALID_OAUTH_CODE"
            });
        }

        return postTokenRequest(
            {
                code: code.trim(),
                client_id: env.GOOGLE_CLIENT_ID,
                client_secret: env.GOOGLE_CLIENT_SECRET,
                redirect_uri: env.GOOGLE_REDIRECT_URI,
                grant_type: "authorization_code"
            },
            { mode: "exchange" }
        );
    }

    async function refreshAccessToken({ refreshToken }) {
        if (typeof refreshToken !== "string" || refreshToken.trim().length === 0) {
            throw new AppError(
                "Stored Google refresh token is missing. Please reconnect your Google account.",
                {
                    statusCode: 401,
                    code: "GOOGLE_RECONNECT_REQUIRED"
                }
            );
        }

        return postTokenRequest(
            {
                refresh_token: refreshToken,
                client_id: env.GOOGLE_CLIENT_ID,
                client_secret: env.GOOGLE_CLIENT_SECRET,
                grant_type: "refresh_token"
            },
            { mode: "refresh" }
        );
    }

    return {
        buildAuthorizationUrl,
        buildAuthAuthorizationUrl,
        verifyAndConsumeStateToken,
        exchangeCodeForTokens,
        refreshAccessToken,
        revokeToken,
        fetchGoogleUserProfile,
        createAuthHandoffCode,
        consumeAuthHandoffCode,
        createPendingLinkToken,
        peekPendingLinkToken,
        recordFailedLinkAttempt,
        consumePendingLinkToken
    };
}
