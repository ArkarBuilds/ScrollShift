import {
    getUserProfileByEmail,
    getUserProfileById,
    updateUserProfile,
    upsertOnboardedUser
} from "../queries/user.queries.js";
import { getShapingWeekProfile, toClientProgressionProfile } from "../config/shaping-weeks.js";
import { AppError } from "../utils/app-error.js";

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
        lastTaskGenerationAt: row.last_task_generation_at
            ? new Date(row.last_task_generation_at).toISOString()
            : null,
        lastTaskGenerationError: row.last_task_generation_error ?? null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
}

export function createUserController({ db, taskGenerationService = null, nowFn }) {
    const getNow = () => (typeof nowFn === "function" ? new Date(nowFn()) : undefined);

    return {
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

                const { user, isNewUser } = await upsertOnboardedUser(db, req.body, { now });

                // Asynchronously prepare initial exercises after onboarding completes.
                taskGenerationService?.triggerReplenishmentAsync(db, {
                    userId: user.user_id,
                    trigger: "onboarding"
                });

                return res.status(isNewUser ? 201 : 200).json({
                    status: isNewUser ? "created" : "updated",
                    user: formatUserProfile(user)
                });
            } catch (error) {
                return next(error);
            }
        },

        async lookupUserByEmail(req, res, next) {
            try {
                const user = await getUserProfileByEmail(db, req.query.email, { now: getNow() });
                if (!user) {
                    return next(
                        new AppError("No account found for that email address", {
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

                // Invalidate stale unattempted tasks if domain changed (preserving completed history)
                // and asynchronously replenish exercises matching the updated learning profile.
                if (taskGenerationService?.handleProfileUpdated) {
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
        }
    };
}
