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
import { AUTH_TOKEN_SCOPES, MAX_SESSION_AGE_SEC } from "../services/auth-token.service.js";
import { CURRENT_CONSENT_VERSION } from "../config/consent.js";
import { GOOGLE_CALENDAR_SCOPES, matchesChallenge } from "../services/google-oauth.service.js";
import { AppError } from "../utils/app-error.js";
import { verifyPassword } from "../utils/password.js";

export function createAuthController({
    db,
    googleOAuthService,
    tokenService,
    authTokenService = null,
    requireConsent = false,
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

    // Single-use, and only for the browser holding the verifier.
    function consumeBoundCode(code, verifier, expectCalendar) {
        const payload = googleOAuthService.consumeAuthHandoffCode(code);
        const isCalendar = payload.status === "calendar_pending";
        if (isCalendar !== expectCalendar || !matchesChallenge(verifier, payload.challenge)) {
            throw new AppError("This Google request was not started in this browser. Please try again.", {
                statusCode: 401,
                code: "INVALID_AUTH_CODE"
            });
        }
        return payload;
    }

    const redirectTo = (res, returnTo, name, value) => {
        const url = new URL(returnTo);
        url.searchParams.set(name, value);
        return res.redirect(302, url.toString());
    };

    return {
        async renewToken(req, res, next) {
            try {
                const { scope, sessionStartedAt } = req.auth;
                const nowSec = Math.floor((getNow()?.getTime() ?? Date.now()) / 1000);
                if (nowSec - sessionStartedAt >= MAX_SESSION_AGE_SEC) {
                    throw new AppError("Please reconnect your ScrollShift account.", {
                        statusCode: 401,
                        code: "SESSION_TOO_OLD"
                    });
                }
                if (requireConsent && req.user.consentVersion !== CURRENT_CONSENT_VERSION) {
                    throw new AppError("Accept the latest privacy notice in the dashboard first.", {
                        statusCode: 403,
                        code: "CONSENT_REQUIRED"
                    });
                }
                const issued = authTokenService.issueAccessToken({
                    userId: req.user.userId,
                    scope,
                    tokenVersion: req.user.tokenVersion,
                    sessionStartedAt
                });
                return res.status(200).json({ authToken: issued.token, authTokenExpiresAt: issued.expiresAt });
            } catch (error) {
                return next(error);
            }
        },

        async completeGoogleCalendar(req, res, next) {
            try {
                const pending = consumeBoundCode(req.body.code, req.body.verifier, true);
                if (pending.userId !== req.user.userId) {
                    throw new AppError("Sign in to the account that started connecting Google Calendar.", {
                        statusCode: 403,
                        code: "OAUTH_ACCOUNT_MISMATCH"
                    });
                }
                const tokens = await googleOAuthService.exchangeCodeForTokens({ code: pending.googleCode });
                const granted = String(tokens.scope).split(/\s+/);
                if (!GOOGLE_CALENDAR_SCOPES.every((scope) => granted.includes(scope))) {
                    throw new AppError("Calendar access was not granted, so nothing was connected.", {
                        statusCode: 400,
                        code: "CALENDAR_SCOPE_DECLINED"
                    });
                }
                const stored = await tokenService.storeCredentials(db, {
                    userId: req.user.userId,
                    accessToken: tokens.accessToken,
                    refreshToken: tokens.refreshToken,
                    tokenExpiry: tokens.tokenExpiry,
                    scope: tokens.scope
                });
                return res.status(200).json({ status: "connected", scope: stored.scope });
            } catch (error) {
                return next(error);
            }
        },

        async initiateGoogleOAuth(req, res, next) {
            try {
                const { userId } = req.user;
                const returnTo = req.query.returnTo || null;
                const result = googleOAuthService.buildAuthorizationUrl({
                    userId,
                    returnTo,
                    challenge: req.query.challenge
                });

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
                const result = googleOAuthService.buildAuthAuthorizationUrl({ returnTo, challenge: req.query.challenge });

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
                    if (state) {
                        try {
                            const verified = googleOAuthService.verifyAndConsumeStateToken(state);
                            if (verified.returnTo) {
                                const name = verified.mode === "auth" ? "googleAuthError" : "googleCalendarError";
                                return redirectTo(res, verified.returnTo, name, String(oauthError));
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
                const verified = googleOAuthService.verifyAndConsumeStateToken(state);
                const { returnTo, challenge } = verified;
                if (!returnTo || !challenge) {
                    throw new AppError("Invalid OAuth state", { statusCode: 400, code: "INVALID_OAUTH_STATE" });
                }

                // Calendar: nothing is stored until the initiating, signed-in browser confirms.
                if (verified.mode !== "auth") {
                    const pending = googleOAuthService.createAuthHandoffCode({
                        status: "calendar_pending",
                        userId: verified.userId,
                        googleCode: code,
                        challenge
                    });
                    return redirectTo(res, returnTo, "googleCalendarCode", pending);
                }

                // Sign-in / sign-up: identity only. No Google tokens are stored.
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

                const signedIn = (userId, extra = {}) => ({
                    status: "authenticated",
                    userId,
                    isNewUser: false,
                    linkedExistingAccount: false,
                    ...extra
                });
                let handoffPayload;

                if (existing && existing.google_sub === googleProfile.sub) {
                    handoffPayload = signedIn(existing.user_id);
                } else if (existing && existing.password_hash) {
                    // Existing email/password account not yet linked to this Google account:
                    // verify ownership of the existing password account before linking.
                    const linkToken = googleOAuthService.createPendingLinkToken({
                        userId: existing.user_id,
                        email: existing.email,
                        googleSub: googleProfile.sub,
                        displayName: googleProfile.name
                    });
                    handoffPayload = { status: "link_required", email: existing.email, linkToken };
                } else if (existing) {
                    // Legacy account with no password_hash and no prior google_sub: link safely.
                    const linked = await linkGoogleAccountToUser(
                        db,
                        { userId: existing.user_id, googleSub: googleProfile.sub, displayName: googleProfile.name },
                        { now }
                    );
                    handoffPayload = signedIn(linked.user_id, { linkedExistingAccount: true });
                } else {
                    const created = await createGoogleUser(
                        db,
                        { email: googleProfile.email, displayName: googleProfile.name, googleSub: googleProfile.sub },
                        { now }
                    );
                    handoffPayload = signedIn(created.user_id, { isNewUser: true });
                }

                const authCode = googleOAuthService.createAuthHandoffCode({ ...handoffPayload, challenge });
                return redirectTo(res, returnTo, "googleAuthCode", authCode);
            } catch (error) {
                return next(error);
            }
        },

        async exchangeGoogleAuthCode(req, res, next) {
            try {
                const payload = consumeBoundCode(req.body.code, req.body.verifier, false);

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
                    googleConnected: (await tokenService.getConnectionStatus(db, payload.userId)).connected,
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

                return res.status(200).json({
                    status: "linked",
                    user: formatUserProfile(linkedUser),
                    ...buildDashboardTokenPayload(linkedUser),
                    googleConnected: (await tokenService.getConnectionStatus(db, linkedUser.user_id)).connected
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
