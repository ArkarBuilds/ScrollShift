import { findUserById } from "../queries/oauth.queries.js";
import {
    createGoogleUser,
    getUserAuthRecordByEmail,
    getUserAuthRecordByGoogleSub,
    getUserAuthRecordById,
    getUserProfileById,
    linkGoogleAccountToUser
} from "../queries/user.queries.js";
import { formatUserProfile } from "./user.controller.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";
import { AppError } from "../utils/app-error.js";
import { verifyPassword } from "../utils/password.js";

export function createAuthController({
    db,
    googleOAuthService,
    tokenService,
    authTokenService = null,
    nowFn
}) {
    const getNow = () => (typeof nowFn === "function" ? new Date(nowFn()) : undefined);

    function buildDashboardTokenPayload(userRow) {
        if (!authTokenService || !userRow?.user_id) {
            return {};
        }
        const issued = authTokenService.issueAccessToken({
            userId: userRow.user_id,
            scope: AUTH_TOKEN_SCOPES.DASHBOARD,
            tokenVersion: Number(userRow.token_version ?? 1)
        });
        return {
            authToken: issued.token,
            authTokenExpiresAt: issued.expiresAt,
            authTokenScope: issued.scope
        };
    }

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

        async initiateGoogleAuth(req, res, next) {
            try {
                const returnTo = req.query.returnTo || null;
                const result = googleOAuthService.buildAuthAuthorizationUrl({ returnTo });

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
                    // If this was an auth-mode redirect with a valid state & returnTo, redirect gracefully.
                    if (state) {
                        try {
                            const verified = googleOAuthService.verifyAndConsumeStateToken(state);
                            if (verified.mode === "auth" && verified.returnTo) {
                                const redirectUrl = new URL(verified.returnTo);
                                redirectUrl.searchParams.set("googleAuthError", String(oauthError));
                                return res.redirect(302, redirectUrl.toString());
                            }
                        } catch {
                            // Fall through to standard error response.
                        }
                    }

                    return next(
                        new AppError(`Google OAuth authorization was denied or failed: ${oauthError}`, {
                            statusCode: 400,
                            code: "GOOGLE_OAUTH_DENIED",
                            details: { oauthError }
                        })
                    );
                }

                // 1. Validate signed CSRF state token and recover mode / application userId.
                const verifiedState = googleOAuthService.verifyAndConsumeStateToken(state);

                // --- Mode A: Unauthenticated Google Sign-In / Sign-Up (+ automatic Calendar connect) ---
                if (verifiedState.mode === "auth") {
                    const now = getNow();
                    const tokens = await googleOAuthService.exchangeCodeForTokens({ code });
                    const googleProfile = await googleOAuthService.fetchGoogleUserProfile({
                        accessToken: tokens.accessToken
                    });

                    // Prefer immutable google_sub match, then fall back to verified email lookup.
                    let existing = await getUserAuthRecordByGoogleSub(db, googleProfile.sub, { now });
                    if (!existing) {
                        existing = await getUserAuthRecordByEmail(db, googleProfile.email, { now });
                    }

                    let handoffPayload;

                    if (existing && existing.google_sub === googleProfile.sub) {
                        // Returning Google user (or already-linked email+Google user)
                        await tokenService.storeCredentials(db, {
                            userId: existing.user_id,
                            accessToken: tokens.accessToken,
                            refreshToken: tokens.refreshToken,
                            tokenExpiry: tokens.tokenExpiry,
                            scope: tokens.scope
                        });
                        handoffPayload = {
                            status: "authenticated",
                            userId: existing.user_id,
                            googleConnected: true,
                            isNewUser: false,
                            linkedExistingAccount: false
                        };
                    } else if (existing && existing.password_hash) {
                        // Existing email/password account not yet linked to this Google account:
                        // verify ownership of the existing password account before linking.
                        const linkToken = googleOAuthService.createPendingLinkToken({
                            userId: existing.user_id,
                            email: existing.email,
                            googleSub: googleProfile.sub,
                            displayName: googleProfile.name,
                            tokens
                        });
                        handoffPayload = {
                            status: "link_required",
                            email: existing.email,
                            linkToken
                        };
                    } else if (existing) {
                        // Legacy account with no password_hash and no prior google_sub: link safely.
                        const linked = await linkGoogleAccountToUser(
                            db,
                            {
                                userId: existing.user_id,
                                googleSub: googleProfile.sub,
                                displayName: googleProfile.name
                            },
                            { now }
                        );
                        await tokenService.storeCredentials(db, {
                            userId: linked.user_id,
                            accessToken: tokens.accessToken,
                            refreshToken: tokens.refreshToken,
                            tokenExpiry: tokens.tokenExpiry,
                            scope: tokens.scope
                        });
                        handoffPayload = {
                            status: "authenticated",
                            userId: linked.user_id,
                            googleConnected: true,
                            isNewUser: false,
                            linkedExistingAccount: true
                        };
                    } else {
                        // Brand-new Google user: create user with password_hash = NULL and store tokens.
                        const created = await createGoogleUser(
                            db,
                            {
                                email: googleProfile.email,
                                displayName: googleProfile.name,
                                googleSub: googleProfile.sub
                            },
                            { now }
                        );
                        await tokenService.storeCredentials(db, {
                            userId: created.user_id,
                            accessToken: tokens.accessToken,
                            refreshToken: tokens.refreshToken,
                            tokenExpiry: tokens.tokenExpiry,
                            scope: tokens.scope
                        });
                        handoffPayload = {
                            status: "authenticated",
                            userId: created.user_id,
                            googleConnected: true,
                            isNewUser: true,
                            linkedExistingAccount: false
                        };
                    }

                    const authCode = googleOAuthService.createAuthHandoffCode(handoffPayload);

                    if (verifiedState.returnTo) {
                        const redirectUrl = new URL(verifiedState.returnTo);
                        redirectUrl.searchParams.set("googleAuthCode", authCode);
                        return res.redirect(302, redirectUrl.toString());
                    }

                    if (handoffPayload.status === "link_required") {
                        return res.status(200).json({
                            status: "link_required",
                            email: handoffPayload.email,
                            linkToken: handoffPayload.linkToken,
                            authCode
                        });
                    }

                    const user = await getUserProfileById(db, handoffPayload.userId, { now });
                    return res.status(200).json({
                        status: "authenticated",
                        authCode,
                        user: formatUserProfile(user),
                        ...buildDashboardTokenPayload(user),
                        googleConnected: true,
                        isNewUser: Boolean(handoffPayload.isNewUser),
                        linkedExistingAccount: Boolean(handoffPayload.linkedExistingAccount)
                    });
                }

                // --- Mode B: Existing authenticated Google Calendar connect flow ---
                const { userId, returnTo } = verifiedState;

                // 2. Verify the application user still exists before storing credentials.
                const user = await findUserById(db, userId, { now: getNow() });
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

        async exchangeGoogleAuthCode(req, res, next) {
            try {
                const payload = googleOAuthService.consumeAuthHandoffCode(req.body.code);

                if (payload.status === "link_required") {
                    return res.status(200).json({
                        status: "link_required",
                        email: payload.email,
                        linkToken: payload.linkToken
                    });
                }

                const user = await getUserProfileById(db, payload.userId, { now: getNow() });
                if (!user) {
                    return next(
                        new AppError("Application user not found", {
                            statusCode: 404,
                            code: "USER_NOT_FOUND"
                        })
                    );
                }

                return res.status(200).json({
                    status: "authenticated",
                    user: formatUserProfile(user),
                    ...buildDashboardTokenPayload(user),
                    googleConnected: Boolean(payload.googleConnected),
                    isNewUser: Boolean(payload.isNewUser),
                    linkedExistingAccount: Boolean(payload.linkedExistingAccount)
                });
            } catch (error) {
                return next(error);
            }
        },

        async confirmGoogleAccountLink(req, res, next) {
            try {
                const now = getNow();
                const { linkToken, password } = req.body;
                const pending = googleOAuthService.peekPendingLinkToken(linkToken);

                const authUser = await getUserAuthRecordById(db, pending.userId, { now });
                if (!authUser || !authUser.password_hash) {
                    return next(
                        new AppError("Account could not be verified for linking.", {
                            statusCode: 404,
                            code: "USER_NOT_FOUND"
                        })
                    );
                }

                const isValid = await verifyPassword(password, authUser.password_hash);
                if (!isValid) {
                    googleOAuthService.recordFailedLinkAttempt(linkToken);
                    return next(
                        new AppError(
                            "Incorrect password. Enter your existing ScrollShift password to verify ownership and link Google.",
                            {
                                statusCode: 401,
                                code: "INVALID_CREDENTIALS"
                            }
                        )
                    );
                }

                // Ownership verified: consume token, link google_sub, and store encrypted calendar tokens.
                const consumed = googleOAuthService.consumePendingLinkToken(linkToken);
                const linkedUser = await linkGoogleAccountToUser(
                    db,
                    {
                        userId: consumed.userId,
                        googleSub: consumed.googleSub,
                        displayName: consumed.displayName
                    },
                    { now }
                );

                await tokenService.storeCredentials(db, {
                    userId: linkedUser.user_id,
                    accessToken: consumed.tokens.accessToken,
                    refreshToken: consumed.tokens.refreshToken,
                    tokenExpiry: consumed.tokens.tokenExpiry,
                    scope: consumed.tokens.scope
                });

                return res.status(200).json({
                    status: "linked",
                    user: formatUserProfile(linkedUser),
                    ...buildDashboardTokenPayload(linkedUser),
                    googleConnected: true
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
        },

        async logout(req, res, next) {
            try {
                if (authTokenService && req.auth?.jti) {
                    await authTokenService.revokeToken(db, {
                        jti: req.auth.jti,
                        userId: req.user.userId,
                        exp: req.auth.exp
                    });
                }
                return res.status(200).json({
                    status: "revoked"
                });
            } catch (error) {
                return next(error);
            }
        },

        async revokeAllSessions(req, res, next) {
            try {
                const updated = authTokenService
                    ? await authTokenService.revokeAllUserTokens(db, req.user.userId)
                    : null;
                return res.status(200).json({
                    status: "revoked_all",
                    tokenVersion: updated?.token_version ?? null
                });
            } catch (error) {
                return next(error);
            }
        }
    };
}
