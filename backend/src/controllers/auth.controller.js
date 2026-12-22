import { findUserById } from "../queries/oauth.queries.js";
import { AppError } from "../utils/app-error.js";

export function createAuthController({ db, googleOAuthService, tokenService }) {
    return {
        async initiateGoogleOAuth(req, res, next) {
            try {
                const { userId } = req.user;
                const returnTo = req.query.returnTo || null;
                const result = googleOAuthService.buildAuthorizationUrl({ userId, returnTo });

                if (req.query.redirect === "true") {
                    return res.redirect(302, result.authorizationUrl);
                }

                return res.status(200).json({
                    authorizationUrl: result.authorizationUrl,
                    stateExpiresAt: result.stateExpiresAt,
                    scopes: result.scopes
                });
            } catch (error) {
                return next(error);
            }
        },

        async handleGoogleCallback(req, res, next) {
            try {
                const { code, state, error: oauthError } = req.query;

                if (oauthError) {
                    return next(
                        new AppError(`Google OAuth authorization was denied or failed: ${oauthError}`, {
                            statusCode: 400,
                            code: "GOOGLE_OAUTH_DENIED",
                            details: { oauthError }
                        })
                    );
                }

                // 1. Validate signed CSRF state token and recover application userId.
                const { userId, returnTo } = googleOAuthService.verifyAndConsumeStateToken(state);

                // 2. Verify the application user still exists before storing credentials.
                const user = await findUserById(db, userId);
                if (!user) {
                    return next(
                        new AppError("Application user associated with OAuth state was not found", {
                            statusCode: 404,
                            code: "USER_NOT_FOUND"
                        })
                    );
                }

                // 3. Exchange authorization code for Google access & refresh tokens.
                const tokens = await googleOAuthService.exchangeCodeForTokens({ code });

                // 4. Encrypt tokens with AES-256-GCM and store in oauth_credentials.
                const stored = await tokenService.storeCredentials(db, {
                    userId,
                    accessToken: tokens.accessToken,
                    refreshToken: tokens.refreshToken,
                    tokenExpiry: tokens.tokenExpiry,
                    scope: tokens.scope
                });

                if (returnTo) {
                    const redirectUrl = new URL(returnTo);
                    redirectUrl.searchParams.set("googleConnected", "true");
                    return res.redirect(302, redirectUrl.toString());
                }

                return res.status(200).json({
                    status: "connected",
                    userId: stored.user_id,
                    tokenExpiry: new Date(stored.token_expiry).toISOString(),
                    scope: stored.scope
                });
            } catch (error) {
                return next(error);
            }
        },

        async getGoogleConnectionStatus(req, res, next) {
            try {
                const status = await tokenService.getConnectionStatus(db, req.user.userId);
                return res.status(200).json({
                    userId: req.user.userId,
                    ...status
                });
            } catch (error) {
                return next(error);
            }
        },

        async disconnectGoogleCalendar(req, res, next) {
            try {
                const result = await tokenService.disconnect(db, req.user.userId);
                return res.status(200).json({
                    status: "disconnected",
                    ...result
                });
            } catch (error) {
                return next(error);
            }
        }
    };
}
