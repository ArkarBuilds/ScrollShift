import { withTransaction } from "../config/database.js";
import {
    clearSelectedCalendarIds,
    deleteCalendarBlocksForUser
} from "../queries/calendar.queries.js";
import {
    deleteOAuthCredentialsByUserId,
    getOAuthCredentialsByUserId,
    updateOAuthAccessToken,
    upsertOAuthCredentials
} from "../queries/oauth.queries.js";
import { decryptSecret, encryptSecret } from "../utils/encryption.js";
import { AppError } from "../utils/app-error.js";

// Refresh tokens proactively when within 5 minutes of expiry.
export const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000;

function tokenAad(userId, tokenKind) {
    return `${userId}:${tokenKind}`;
}

/**
 * Manages encrypted persistence, decryption, and automatic refresh of Google OAuth credentials.
 */
export function createTokenService({
    env,
    googleOAuthService,
    nowFn = () => Date.now(),
    refreshBufferMs = DEFAULT_REFRESH_BUFFER_MS
}) {
    function getEncryptionKey() {
        return env?.TOKEN_ENCRYPTION_KEY;
    }

    async function storeCredentials(db, { userId, accessToken, refreshToken, tokenExpiry, scope }) {
        const key = getEncryptionKey();
        const encryptedAccessToken = encryptSecret(accessToken, key, {
            aad: tokenAad(userId, "access_token")
        });

        let encryptedRefreshToken;

        if (typeof refreshToken === "string" && refreshToken.length > 0) {
            encryptedRefreshToken = encryptSecret(refreshToken, key, {
                aad: tokenAad(userId, "refresh_token")
            });
        } else {
            // Google may omit refresh_token on repeat consent; preserve existing encrypted token if present.
            const existing = await getOAuthCredentialsByUserId(db, userId);
            if (!existing?.encrypted_refresh_token) {
                throw new AppError(
                    "Google did not return a refresh token. Please reconnect and grant offline access.",
                    {
                        statusCode: 400,
                        code: "MISSING_REFRESH_TOKEN"
                    }
                );
            }
            encryptedRefreshToken = existing.encrypted_refresh_token;
        }

        return upsertOAuthCredentials(db, {
            userId,
            encryptedAccessToken,
            encryptedRefreshToken,
            tokenExpiry,
            scope
        });
    }

    /** Asks Google to withdraw this account's grant. Stored tokens are deleted by the caller. */
    async function revokeGoogleGrant(db, userId) {
        const record = await getOAuthCredentialsByUserId(db, userId);
        if (!record) return false;
        const refreshToken = decryptSecret(record.encrypted_refresh_token, getEncryptionKey(), {
            aad: tokenAad(userId, "refresh_token")
        });
        return googleOAuthService.revokeToken({ token: refreshToken });
    }

    async function getConnectionStatus(db, userId) {
        const record = await getOAuthCredentialsByUserId(db, userId);
        if (!record) {
            return {
                connected: false,
                connectedAt: null,
                tokenExpiry: null,
                scope: null
            };
        }

        return {
            connected: true,
            connectedAt: record.created_at ? new Date(record.created_at).toISOString() : null,
            tokenExpiry: new Date(record.token_expiry).toISOString(),
            scope: record.scope
        };
    }

    async function getValidAccessToken(db, { userId, forceRefresh = false }) {
        const record = await getOAuthCredentialsByUserId(db, userId);

        if (!record) {
            throw new AppError(
                "Google Calendar is not connected for this user. Please connect your Google account.",
                {
                    statusCode: 401,
                    code: "GOOGLE_RECONNECT_REQUIRED"
                }
            );
        }

        const key = getEncryptionKey();
        const expiryMs = new Date(record.token_expiry).getTime();
        const now = nowFn();
        const needsRefresh =
            forceRefresh || !Number.isFinite(expiryMs) || expiryMs <= now + refreshBufferMs;

        if (!needsRefresh) {
            const accessToken = decryptSecret(record.encrypted_access_token, key, {
                aad: tokenAad(userId, "access_token")
            });

            return {
                accessToken,
                refreshed: false,
                tokenExpiry: new Date(expiryMs).toISOString(),
                scope: record.scope
            };
        }

        if (!record.encrypted_refresh_token) {
            await deleteOAuthCredentialsByUserId(db, userId);
            throw new AppError(
                "Refresh token is missing. Please reconnect your Google Calendar account.",
                {
                    statusCode: 401,
                    code: "GOOGLE_RECONNECT_REQUIRED"
                }
            );
        }

        let refreshToken;
        try {
            refreshToken = decryptSecret(record.encrypted_refresh_token, key, {
                aad: tokenAad(userId, "refresh_token")
            });
        } catch {
            throw new AppError(
                "Stored Google credentials could not be decrypted. Please reconnect your Google account.",
                {
                    statusCode: 401,
                    code: "GOOGLE_RECONNECT_REQUIRED"
                }
            );
        }

        let refreshedTokens;
        try {
            refreshedTokens = await googleOAuthService.refreshAccessToken({ refreshToken });
        } catch (error) {
            // Remove permanently revoked credentials so subsequent requests do not repeatedly hit Google.
            if (error?.code === "GOOGLE_TOKEN_REVOKED") {
                await deleteOAuthCredentialsByUserId(db, userId);
                throw new AppError(
                    "Google Calendar access was revoked or expired. Please reconnect your Google account.",
                    {
                        statusCode: 401,
                        code: "GOOGLE_RECONNECT_REQUIRED"
                    }
                );
            }
            throw error;
        }

        const encryptedAccessToken = encryptSecret(refreshedTokens.accessToken, key, {
            aad: tokenAad(userId, "access_token")
        });

        // Handle refresh-token rotation if Google returns a replacement refresh token.
        const encryptedRefreshToken = refreshedTokens.refreshToken
            ? encryptSecret(refreshedTokens.refreshToken, key, {
                aad: tokenAad(userId, "refresh_token")
            })
            : null;

        await updateOAuthAccessToken(db, {
            userId,
            encryptedAccessToken,
            encryptedRefreshToken,
            tokenExpiry: refreshedTokens.tokenExpiry,
            scope: refreshedTokens.scope
        });

        return {
            accessToken: refreshedTokens.accessToken,
            refreshed: true,
            tokenExpiry: refreshedTokens.tokenExpiry,
            scope: refreshedTokens.scope || record.scope
        };
    }

    async function disconnect(db, userId) {
        await revokeGoogleGrant(db, userId).catch(() => {});
        return withTransaction(db, async (tx) => {
            const deleted = await deleteOAuthCredentialsByUserId(tx, userId);
            const clearedBlocks = await deleteCalendarBlocksForUser(tx, userId);
            await clearSelectedCalendarIds(tx, userId);
            return {
                disconnected: Boolean(deleted),
                clearedBlocks,
                userId
            };
        });
    }

    return {
        storeCredentials,
        getConnectionStatus,
        revokeGoogleGrant,
        getValidAccessToken,
        disconnect
    };
}
