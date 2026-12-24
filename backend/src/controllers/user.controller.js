import {
    createEmailPasswordUser,
    getUserAuthRecordByEmail,
    getUserProfileByEmail,
    getUserProfileById,
    updateUserProfile,
    upsertOnboardedUser
} from "../queries/user.queries.js";
import { getShapingWeekProfile, toClientProgressionProfile } from "../config/shaping-weeks.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";
import { AppError } from "../utils/app-error.js";
import { hashPassword, verifyPassword } from "../utils/password.js";

export function formatUserProfile(row) {
    if (!row) {
        return null;
    }

    return {
        userId: row.user_id,
        email: row.email,
        displayName: row.display_name ?? null,
        targetDomain: row.target_domain ?? null,
        skillLevel: row.skill_level ?? null,
        learningObjective: row.learning_objective ?? null,
        preferredTaskTypes: Array.isArray(row.preferred_task_types) ? row.preferred_task_types : [],
        preferredTaskDurationSec: row.preferred_task_duration_sec ?? null,
        wakeUpTime: row.wake_up_time || "08:00",
        timezone: row.timezone || "Asia/Kuala_Lumpur",
        staminaBaselineSec: row.stamina_baseline_sec ?? 0,
        preferredWorkspaceUri: row.preferred_workspace_uri ?? null,
        currentShapingWeek: getShapingWeekProfile(row.current_shaping_week ?? 1).week,
        shapingWeekProfile: toClientProgressionProfile(row.current_shaping_week ?? 1),
        progressionStartedAt: row.progression_started_at
            ? new Date(row.progression_started_at).toISOString()
            : row.created_at
              ? new Date(row.created_at).toISOString()
              : null,
        selectedCalendarIds: Array.isArray(row.selected_calendar_ids)
            ? row.selected_calendar_ids
            : null,
        onboardingCompleted: Boolean(row.onboarding_completed),
        hasPassword: Boolean(row.has_password),
        googleLinked: Boolean(row.google_sub),
        lastTaskGenerationAt: row.last_task_generation_at
            ? new Date(row.last_task_generation_at).toISOString()
            : null,
        lastTaskGenerationError: row.last_task_generation_error ?? null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
}

export function createUserController({
    db,
    taskGenerationService = null,
    companionPairingService = null,
    authTokenService = null,
    nowFn
}) {
    const getNow = () => (typeof nowFn === "function" ? new Date(nowFn()) : undefined);

    function buildAuthTokenPayload(userRow, scope = AUTH_TOKEN_SCOPES.DASHBOARD) {
        if (!authTokenService || !userRow?.user_id) {
            return {};
        }
        const issued = authTokenService.issueAccessToken({
            userId: userRow.user_id,
            scope,
            tokenVersion: Number(userRow.token_version ?? 1)
        });
        return {
            authToken: issued.token,
            authTokenExpiresAt: issued.expiresAt,
            authTokenScope: issued.scope
        };
    }

    return {
        async registerUser(req, res, next) {
            try {
                const now = getNow();
                const existing = await getUserProfileByEmail(db, req.body.email, { now });
                if (existing) {
                    return next(
                        new AppError(
                            "This email is already associated with an account. Please log in instead.",
                            {
                                statusCode: 409,
                                code: "EMAIL_ALREADY_EXISTS"
                            }
                        )
                    );
                }

                const passwordHash = await hashPassword(req.body.password);
                const user = await createEmailPasswordUser(
                    db,
                    {
                        email: req.body.email,
                        passwordHash,
                        displayName: req.body.displayName ?? null,
                        timezone: req.body.timezone ?? "Asia/Kuala_Lumpur"
                    },
                    { now }
                );

                return res.status(201).json({
                    status: "created",
                    user: formatUserProfile(user),
                    ...buildAuthTokenPayload(user, AUTH_TOKEN_SCOPES.DASHBOARD)
                });
            } catch (error) {
                if (error?.code === "23505") {
                    return next(
                        new AppError(
                            "This email is already associated with an account. Please log in instead.",
                            {
                                statusCode: 409,
                                code: "EMAIL_ALREADY_EXISTS"
                            }
                        )
                    );
                }
                return next(error);
            }
        },

        async loginUser(req, res, next) {
            try {
                const now = getNow();
                const authUser = await getUserAuthRecordByEmail(db, req.body.email, { now });

                if (!authUser) {
                    return next(
                        new AppError("Invalid email or password.", {
                            statusCode: 401,
                            code: "INVALID_CREDENTIALS"
                        })
                    );
                }

                if (!authUser.password_hash) {
                    if (authUser.google_sub) {
                        return next(
                            new AppError(
                                "This account uses Google Sign-In. Please click Continue with Google.",
                                {
                                    statusCode: 401,
                                    code: "GOOGLE_SIGNIN_REQUIRED"
                                }
                            )
                        );
                    }
                    return next(
                        new AppError("Invalid email or password.", {
                            statusCode: 401,
                            code: "INVALID_CREDENTIALS"
                        })
                    );
                }

                const isValid = await verifyPassword(req.body.password, authUser.password_hash);
                if (!isValid) {
                    return next(
                        new AppError("Invalid email or password.", {
                            statusCode: 401,
                            code: "INVALID_CREDENTIALS"
                        })
                    );
                }

                const loginScope =
                    req.body.clientType === AUTH_TOKEN_SCOPES.COMPANION
                        ? AUTH_TOKEN_SCOPES.COMPANION
                        : AUTH_TOKEN_SCOPES.DASHBOARD;

                return res.status(200).json({
                    status: "authenticated",
                    user: formatUserProfile(authUser),
                    ...buildAuthTokenPayload(authUser, loginScope)
                });
            } catch (error) {
                return next(error);
            }
        },

        async onboardUser(req, res, next) {
            try {
                const now = getNow();
                const existing = await getUserProfileByEmail(db, req.body.email, { now });
                if (existing) {
                    return next(
                        new AppError(
                            "This email is already associated with an account. Please log in instead.",
                            {
                                statusCode: 409,
                                code: "EMAIL_ALREADY_EXISTS"
                            }
                        )
                    );
                }

                const passwordHash = req.body.password
                    ? await hashPassword(req.body.password)
                    : null;

                const { user, isNewUser } = await upsertOnboardedUser(
                    db,
                    {
                        ...req.body,
                        passwordHash
                    },
                    { now }
                );

                // Asynchronously prepare initial exercises after onboarding completes.
                taskGenerationService?.triggerReplenishmentAsync(db, {
                    userId: user.user_id,
                    trigger: "onboarding"
                });

                return res.status(isNewUser ? 201 : 200).json({
                    status: isNewUser ? "created" : "updated",
                    user: formatUserProfile(user),
                    ...buildAuthTokenPayload(user, AUTH_TOKEN_SCOPES.DASHBOARD)
                });
            } catch (error) {
                return next(error);
            }
        },

        async getMyProfile(req, res, next) {
            try {
                const user = await getUserProfileById(db, req.user.userId, { now: getNow() });
                if (!user) {
                    return next(
                        new AppError("Application user not found", {
                            statusCode: 404,
                            code: "USER_NOT_FOUND"
                        })
                    );
                }
                return res.status(200).json({ user: formatUserProfile(user) });
            } catch (error) {
                return next(error);
            }
        },

        async updateMyProfile(req, res, next) {
            try {
                const now = getNow();
                const previousProfile = await getUserProfileById(db, req.user.userId, { now });
                if (!previousProfile) {
                    return next(
                        new AppError("Application user not found", {
                            statusCode: 404,
                            code: "USER_NOT_FOUND"
                        })
                    );
                }

                const updated = await updateUserProfile(db, req.user.userId, req.body, { now });

                const justCompletedOnboarding =
                    !previousProfile.onboarding_completed && Boolean(updated?.onboarding_completed);

                if (justCompletedOnboarding) {
                    taskGenerationService?.triggerReplenishmentAsync(db, {
                        userId: updated.user_id,
                        trigger: "onboarding"
                    });
                } else if (taskGenerationService?.handleProfileUpdated) {
                    // Invalidate stale unattempted tasks if domain changed (preserving completed history)
                    // and asynchronously replenish exercises matching the updated learning profile.
                    await taskGenerationService
                        .handleProfileUpdated(db, {
                            userId: updated.user_id,
                            previousProfile,
                            updatedProfile: updated
                        })
                        .catch(() => {});
                }

                return res.status(200).json({
                    status: "updated",
                    user: formatUserProfile(updated)
                });
            } catch (error) {
                return next(error);
            }
        },

        async createCompanionPairingCode(req, res, next) {
            try {
                if (!companionPairingService) {
                    return next(
                        new AppError("Companion pairing service is not available.", {
                            statusCode: 503,
                            code: "SERVICE_UNAVAILABLE"
                        })
                    );
                }
                const issued = companionPairingService.issuePairingCode(req.user.userId);
                return res.status(201).json(issued);
            } catch (error) {
                return next(error);
            }
        },

        async exchangeCompanionPairingCode(req, res, next) {
            try {
                if (!companionPairingService) {
                    return next(
                        new AppError("Companion pairing service is not available.", {
                            statusCode: 503,
                            code: "SERVICE_UNAVAILABLE"
                        })
                    );
                }
                const { userId } = companionPairingService.consumePairingCode(req.body.code);
                const user = await getUserProfileById(db, userId, { now: getNow() });
                if (!user) {
                    return next(
                        new AppError("Application user not found", {
                            statusCode: 404,
                            code: "USER_NOT_FOUND"
                        })
                    );
                }
                return res.status(200).json({
                    status: "connected",
                    user: formatUserProfile(user),
                    ...buildAuthTokenPayload(user, AUTH_TOKEN_SCOPES.COMPANION)
                });
            } catch (error) {
                return next(error);
            }
        },

        async createExtensionToken(req, res, next) {
            try {
                if (!authTokenService) {
                    return next(
                        new AppError("Authentication service is not available.", {
                            statusCode: 503,
                            code: "SERVICE_UNAVAILABLE"
                        })
                    );
                }
                const issued = authTokenService.issueAccessToken({
                    userId: req.user.userId,
                    scope: AUTH_TOKEN_SCOPES.EXTENSION,
                    tokenVersion: req.user.tokenVersion ?? 1
                });
                return res.status(201).json({
                    authToken: issued.token,
                    authTokenExpiresAt: issued.expiresAt,
                    authTokenScope: issued.scope
                });
            } catch (error) {
                return next(error);
            }
        }
    };
}
