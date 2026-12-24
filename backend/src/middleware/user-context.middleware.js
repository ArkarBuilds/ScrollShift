import { z } from "zod";
import { findUserById } from "../queries/oauth.queries.js";
import { AppError } from "../utils/app-error.js";

const uuidSchema = z.guid();
const BEARER_PREFIX_REGEX = /^Bearer\s+(.+)$/i;

/**
 * Extracts a Bearer token from the Authorization header.
 * Never accepts raw x-user-id headers, query parameters, or request body userId fields.
 */
function extractBearerToken(req) {
    const authHeader = req.header("authorization");
    if (!authHeader) {
        return null;
    }
    const match = BEARER_PREFIX_REGEX.exec(String(authHeader).trim());
    return match ? match[1].trim() : null;
}

/**
 * Strict signed-token authentication & scope-enforcement middleware.
 *
 * Verifies on every protected request:
 * 1. Presence of a valid `Authorization: Bearer <token>` header.
 * 2. HS256 JWT signature, issuer, audience, and expiration.
 * 3. Token scope matches `allowedScopes` (if specified).
 * 4. Subject UUID exists in `users`.
 * 5. Token version (`tv`) matches `users.token_version` (global revocation check).
 * 6. Token `jti` is not present in `revoked_tokens` (single-token revocation check).
 */
export function createUserContextMiddleware({
    db,
    authTokenService,
    allowedScopes = null,
    nowFn
}) {
    const getNow = () => (typeof nowFn === "function" ? new Date(nowFn()) : undefined);
    const scopeSet =
        Array.isArray(allowedScopes) && allowedScopes.length > 0 ? new Set(allowedScopes) : null;

    return async (req, res, next) => {
        try {
            if (!authTokenService) {
                return next(
                    new AppError("Authentication service is not configured", {
                        statusCode: 500,
                        code: "AUTH_CONFIG_ERROR"
                    })
                );
            }

            const token = extractBearerToken(req);
            if (!token) {
                return next(
                    new AppError("Authentication required. Provide a valid Bearer token.", {
                        statusCode: 401,
                        code: "AUTHENTICATION_REQUIRED"
                    })
                );
            }

            const claims = authTokenService.verifyAccessToken(token);

            if (scopeSet && !scopeSet.has(claims.scope)) {
                return next(
                    new AppError(
                        "Your authentication token does not have permission to access this endpoint.",
                        {
                            statusCode: 403,
                            code: "INSUFFICIENT_TOKEN_SCOPE"
                        }
                    )
                );
            }

            const parsedUserId = uuidSchema.safeParse(claims.userId);
            if (!parsedUserId.success) {
                return next(
                    new AppError("Invalid authentication token", {
                        statusCode: 401,
                        code: "INVALID_AUTH_TOKEN"
                    })
                );
            }

            const user = await findUserById(db, parsedUserId.data, { now: getNow() });
            if (!user) {
                return next(
                    new AppError("Authentication token is no longer valid.", {
                        statusCode: 401,
                        code: "INVALID_AUTH_TOKEN"
                    })
                );
            }

            const currentTokenVersion = Number(user.token_version ?? 1);
            if (claims.tokenVersion !== currentTokenVersion) {
                return next(
                    new AppError("Authentication session has been revoked. Please sign in again.", {
                        statusCode: 401,
                        code: "TOKEN_REVOKED"
                    })
                );
            }

            const revoked = await authTokenService.isRevoked(db, claims.jti);
            if (revoked) {
                return next(
                    new AppError("Authentication token has been revoked. Please sign in again.", {
                        statusCode: 401,
                        code: "TOKEN_REVOKED"
                    })
                );
            }

            req.user = {
                userId: user.user_id,
                email: user.email,
                currentShapingWeek: user.current_shaping_week,
                tokenVersion: currentTokenVersion,
                consentVersion: user.consent_version ?? null
            };
            req.auth = {
                sessionStartedAt: claims.sessionStartedAt,
                scope: claims.scope,
                jti: claims.jti,
                exp: claims.exp,
                tokenVersion: claims.tokenVersion
            };

            return next();
        } catch (error) {
            return next(error);
        }
    };
}
