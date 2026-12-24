import {
    getShapingWeekProfile,
    resolveTaskDurationSec,
    selectTaskTypeForGeneration,
    toClientProgressionProfile
} from "../config/shaping-weeks.js";
import { getCalendarBlocksForUser } from "../queries/calendar.queries.js";
import {
    deleteAvailableTasksForOtherDomain,
    getAvailableTaskIdsForUser,
    getAvailableTasksForUser,
    getRecentPromptsForUser,
    getResolvedTaskStatusesForUser,
    getTaskCountsForUser,
    getTaskHistoryForUser,
    insertMicroTasks,
    markTasksAsSynced,
    updateMicroTaskStatus
} from "../queries/task.queries.js";
import { getUserProfileById, recordTaskGenerationRun } from "../queries/user.queries.js";
import { dbRowToExtensionTask } from "../utils/task-mapper.js";
import { AppError } from "../utils/app-error.js";

const DEFAULT_TARGET_BUFFER = 6;
const DEFAULT_MAX_BUFFER = 12;
const DEFAULT_FAILURE_COOLDOWN_MS = 60_000;
const MAX_FAILURE_COOLDOWN_MS = 15 * 60_000;

function normalizePromptKey(prompt) {
    return String(prompt || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

/**
 * Orchestrates schedule-aware asynchronous micro-task generation, deduplication,
 * inventory caps, task history, status updates, and Chrome extension sync.
 */
export function createTaskGenerationService({
    geminiService,
    targetBufferSize = DEFAULT_TARGET_BUFFER,
    maxAvailableBuffer = DEFAULT_MAX_BUFFER,
    failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS,
    autoReplenish = true,
    nowFn = () => new Date()
}) {
    // Per-user concurrency lock and transient failure cooldown tracking.
    const inFlightByUser = new Map();
    const failureStateByUser = new Map();

    async function runGenerationLocked(db, { userId, count, taskType, force = false } = {}) {
        const user = await getUserProfileById(db, userId, { now: nowFn() });
        if (!user) {
            throw new AppError("Application user not found", {
                statusCode: 404,
                code: "USER_NOT_FOUND"
            });
        }

        if (!user.target_domain || !user.skill_level) {
            throw new AppError(
                "Please configure your programming domain and skill level before generating micro-tasks.",
                {
                    statusCode: 400,
                    code: "LEARNING_PROFILE_INCOMPLETE"
                }
            );
        }

        const nowIso = nowFn().toISOString();
        const [counts, upcomingWindows] = await Promise.all([
            getTaskCountsForUser(db, userId, { currentWeekOnly: true }),
            getCalendarBlocksForUser(db, {
                userId,
                from: nowIso,
                slotType: "Unallocated"
            })
        ]);

        // Enforce task inventory cap so generation never creates unlimited tasks.
        const remainingCapacity = Math.max(0, maxAvailableBuffer - counts.available);

        if (remainingCapacity === 0) {
            return {
                status: "skipped_inventory_full",
                generatedCount: 0,
                skippedDuplicates: 0,
                availableCount: counts.available,
                maxAvailableBuffer,
                upcomingWindowCount: upcomingWindows.length,
                tasks: []
            };
        }

const neededToFillBuffer = Math.max(0, targetBufferSize - counts.available);

        if (!force && count === undefined && neededToFillBuffer === 0) {
            return {
                status: "sufficient_inventory",
                generatedCount: 0,
                skippedDuplicates: 0,
                availableCount: counts.available,
                maxAvailableBuffer,
                upcomingWindowCount: upcomingWindows.length,
                tasks: []
            };
        }

        const requestedCount = count !== undefined ? Number(count) : Math.max(1, neededToFillBuffer);
        const maxBatchSize = Math.max(DEFAULT_TARGET_BUFFER, targetBufferSize);
        const batchCount = Math.min(maxBatchSize, remainingCapacity, Math.max(1, requestedCount));

        // Calculate representative available window minutes from upcoming Unallocated blocks.
        const firstWindow = upcomingWindows[0];
        const availableMinutes = firstWindow
            ? Math.max(
                  15,
                  Math.round(
                      (Date.parse(firstWindow.end_time) - Date.parse(firstWindow.start_time)) / 60000
                  )
              )
            : 30;

        const resolvedTaskType = selectTaskTypeForGeneration({
            shapingWeek: user.current_shaping_week,
            requestedTaskType: taskType,
            preferredTaskTypes: user.preferred_task_types
        });

        const resolvedDurationSec = resolveTaskDurationSec({
            shapingWeek: user.current_shaping_week,
            preferredDurationSec: user.preferred_task_duration_sec,
            availableMinutes
        });

        const existingPrompts = await getRecentPromptsForUser(db, userId, 50);
        const existingKeys = new Set(existingPrompts.map(normalizePromptKey));

        let generated;
        try {
            generated = await geminiService.generateMicroTasks({
                targetDomain: user.target_domain,
                skillLevel: user.skill_level,
                learningObjective:
                    user.learning_objective || `Build practical ${user.target_domain} proficiency`,
                availableMinutes,
                shapingWeek: user.current_shaping_week,
                taskType: resolvedTaskType,
                durationSec: resolvedDurationSec,
                count: batchCount,
                existingPrompts
            });
        } catch (error) {
            const prevFailure = failureStateByUser.get(userId) || { consecutiveFailures: 0 };
            const consecutiveFailures = prevFailure.consecutiveFailures + 1;
            const backoffMs = Math.min(
                MAX_FAILURE_COOLDOWN_MS,
                failureCooldownMs * 2 ** (consecutiveFailures - 1)
            );
            failureStateByUser.set(userId, {
                consecutiveFailures,
                lastError: error.message,
                nextRetryAtMs: nowFn().getTime() + backoffMs
            });

            await recordTaskGenerationRun(db, {
                userId,
                errorMessage: error.message
            });
            throw error;
        }

        // Prevent saving duplicate prompts already present in the user's inventory/history.
        const uniqueTasks = [];
        let skippedDuplicates = 0;

        for (const task of generated) {
            const key = normalizePromptKey(task.prompt);
            if (!key || existingKeys.has(key)) {
                skippedDuplicates += 1;
                continue;
            }
            existingKeys.add(key);
            uniqueTasks.push(task);
        }

        const savedRows = await insertMicroTasks(db, userId, uniqueTasks);
        const completedAt = nowFn().toISOString();

        failureStateByUser.delete(userId);
        await recordTaskGenerationRun(db, {
            userId,
            generatedAt: completedAt,
            errorMessage: null
        });

        return {
            status: savedRows.length > 0 ? "generated" : "no_new_unique_tasks",
            generatedCount: savedRows.length,
            skippedDuplicates,
            availableCount: counts.available + savedRows.length,
            maxAvailableBuffer,
            upcomingWindowCount: upcomingWindows.length,
            shapingWeek: user.current_shaping_week,
            taskType: resolvedTaskType,
            durationSec: resolvedDurationSec,
            generatedAt: completedAt,
            tasks: savedRows.map(dbRowToExtensionTask)
        };
    }

    async function generateTasksForUser(
        db,
        { userId, count, taskType, force = false } = {}
    ) {
        if (inFlightByUser.has(userId)) {
            return {
                status: "already_in_progress",
                generatedCount: 0,
                skippedDuplicates: 0,
                tasks: []
            };
        }

        const workPromise = runGenerationLocked(db, { userId, count, taskType, force }).finally(
            () => {
                inFlightByUser.delete(userId);
            }
        );
        inFlightByUser.set(userId, workPromise);
        return workPromise;
    }

    /**
     * Centralized replenishment entry point used by all automatic triggers
     * (schedule sync, task completion/dismissal, extension sync, onboarding, profile update).
     * Never throws to callers when invoked via `triggerReplenishmentAsync`.
     */
    async function replenishTasksForUser(
        db,
        { userId, trigger = "automatic", ignoreCooldown = false } = {}
    ) {
        if (!autoReplenish) {
            return { status: "skipped_disabled", trigger, generatedCount: 0, tasks: [] };
        }

        if (!geminiService.isConfigured()) {
            return { status: "skipped_not_configured", trigger, generatedCount: 0, tasks: [] };
        }

        if (inFlightByUser.has(userId)) {
            return { status: "already_in_progress", trigger, generatedCount: 0, tasks: [] };
        }

        const failureState = failureStateByUser.get(userId);
        const nowMs = nowFn().getTime();
        if (!ignoreCooldown && failureState && nowMs < failureState.nextRetryAtMs) {
            return {
                status: "skipped_cooldown",
                trigger,
                retryAt: new Date(failureState.nextRetryAtMs).toISOString(),
                generatedCount: 0,
                tasks: []
            };
        }

        const workPromise = runGenerationLocked(db, { userId, force: false })
            .then((result) => ({ ...result, trigger }))
            .finally(() => {
                inFlightByUser.delete(userId);
            });

        inFlightByUser.set(userId, workPromise);
        return workPromise;
    }

    /**
     * Fire-and-forget wrapper so automatic replenishment never blocks HTTP responses
     * or fails the primary operation (schedule sync, task status update, extension sync, profile update).
     */
    function triggerReplenishmentAsync(db, { userId, trigger = "automatic", ignoreCooldown = false } = {}) {
        if (!autoReplenish || !geminiService.isConfigured() || inFlightByUser.has(userId)) {
            return null;
        }

        // Invoke replenishTasksForUser synchronously so the per-user lock is acquired
        // immediately before returning, while all DB/Gemini I/O executes asynchronously.
        return replenishTasksForUser(db, { userId, trigger, ignoreCooldown }).catch(() => ({
            status: "failed_background",
            trigger,
            generatedCount: 0,
            tasks: []
        }));
    }

    async function waitForInFlightReplenishment(userId) {
        const pending = inFlightByUser.get(userId);
        if (pending) {
            await pending.catch(() => {});
        }
    }

    /**
     * Handles technical learning profile updates:
     * - Preserves all completed, dismissed, and consumed task history.
     * - Removes unattempted `available` tasks from a previous programming domain when domain changes.
     * - Triggers asynchronous replenishment with the updated profile.
     */
    async function handleProfileUpdated(
        db,
        { userId, previousProfile, updatedProfile } = {}
    ) {
        if (!updatedProfile?.target_domain || !updatedProfile?.skill_level) {
            return { invalidatedCount: 0, replenished: false };
        }

        const domainChanged =
            Boolean(previousProfile?.target_domain) &&
            previousProfile.target_domain.trim().toLowerCase() !==
                updatedProfile.target_domain.trim().toLowerCase();

        const skillChanged =
            previousProfile?.skill_level !== updatedProfile.skill_level;
        const objectiveChanged =
            (previousProfile?.learning_objective || "").trim() !==
            (updatedProfile.learning_objective || "").trim();
        const taskTypesChanged =
            JSON.stringify(previousProfile?.preferred_task_types || []) !==
            JSON.stringify(updatedProfile.preferred_task_types || []);
        const durationChanged =
            previousProfile?.preferred_task_duration_sec !==
            updatedProfile.preferred_task_duration_sec;

        let invalidatedCount = 0;
        if (domainChanged) {
            // Only remove unattempted available tasks from the old domain; never delete completed history.
            invalidatedCount = await deleteAvailableTasksForOtherDomain(db, {
                userId,
                targetDomain: updatedProfile.target_domain
            });
        }

        const profileGoalChanged =
            domainChanged || skillChanged || objectiveChanged || taskTypesChanged || durationChanged;

        if (profileGoalChanged) {
            // Reset cooldown when user intentionally updates their learning profile.
            failureStateByUser.delete(userId);
            triggerReplenishmentAsync(db, {
                userId,
                trigger: "profile_update",
                ignoreCooldown: true
            });
        }

        return { invalidatedCount, replenished: profileGoalChanged };
    }

    async function getAvailableTasks(db, { userId, limit, targetDomain, taskType }) {
        const rows = await getAvailableTasksForUser(db, { userId, limit, targetDomain, taskType });
        return {
            userId,
            count: rows.length,
            tasks: rows.map(dbRowToExtensionTask)
        };
    }

    async function getTaskStatus(db, { userId }) {
        const now = nowFn();
        const [user, counts, recentRows, upcomingWindows] = await Promise.all([
            getUserProfileById(db, userId, { now }),
            getTaskCountsForUser(db, userId, { currentWeekOnly: true }),
            getTaskHistoryForUser(db, { userId, limit: 10 }),
            getCalendarBlocksForUser(db, {
                userId,
                from: now.toISOString(),
                slotType: "Unallocated"
            })
        ]);

        const weekProfile = getShapingWeekProfile(user?.current_shaping_week || 1);
        const failureState = failureStateByUser.get(userId);
        const nowMs = nowFn().getTime();
        const cooldownUntil =
            failureState && nowMs < failureState.nextRetryAtMs
                ? new Date(failureState.nextRetryAtMs).toISOString()
                : null;

        return {
            userId,
            geminiConfigured: geminiService.isConfigured(),
            geminiModel: geminiService.getModel(),
            generationActive: Boolean(
                geminiService.isConfigured() && user?.target_domain && user?.skill_level
            ),
            replenishmentInProgress: inFlightByUser.has(userId),
            replenishmentCooldownUntil: cooldownUntil,
            shapingWeek: weekProfile.week,
            shapingWeekLabel: weekProfile.label,
            shapingWeekProfile: toClientProgressionProfile(weekProfile.week),
            preferredWorkspaceUri: user?.preferred_workspace_uri ?? null,
            counts,
            maxAvailableBuffer,
            upcomingLearningWindows: upcomingWindows.length,
            lastGenerationAt: user?.last_task_generation_at
                ? new Date(user.last_task_generation_at).toISOString()
                : null,
            lastGenerationError: user?.last_task_generation_error ?? null,
            recentTasks: recentRows.map(dbRowToExtensionTask)
        };
    }

    async function getTaskHistory(db, { userId, limit, status }) {
        const rows = await getTaskHistoryForUser(db, { userId, limit, status });
        return {
            userId,
            count: rows.length,
            tasks: rows.map(dbRowToExtensionTask)
        };
    }

    async function setTaskStatus(db, { userId, taskId, status }) {
        const updated = await updateMicroTaskStatus(db, { userId, taskId, status });
        if (!updated) {
            throw new AppError("Micro-task not found for this user", {
                statusCode: 404,
                code: "TASK_NOT_FOUND"
            });
        }

        if (status === "completed" || status === "dismissed") {
            triggerReplenishmentAsync(db, {
                userId,
                trigger: `task_${status}`
            });
        }

        return {
            status: "updated",
            task: dbRowToExtensionTask(updated)
        };
    }

    async function syncTasksForExtension(db, { userId, limit = 10 }) {
        const now = nowFn();
        const [user, rows, availableTaskIds, resolvedRows] = await Promise.all([
            getUserProfileById(db, userId, { now }),
            getAvailableTasksForUser(db, { userId, limit }),
            getAvailableTaskIdsForUser(db, userId),
            getResolvedTaskStatusesForUser(db, { userId, limit: 100 })
        ]);
        const weekProfile = getShapingWeekProfile(user?.current_shaping_week || 1);
        const taskIds = rows.map((r) => r.task_id);
        const syncedRows = taskIds.length > 0
            ? await markTasksAsSynced(db, { userId, taskIds })
            : [];

        // Asynchronously replenish inventory if below target; extension picks up new tasks on next sync.
        triggerReplenishmentAsync(db, {
            userId,
            trigger: "extension_sync"
        });

        return {
            status: "synced",
            userId,
            targetDomain: user?.target_domain ?? null,
            replenishmentInProgress: inFlightByUser.has(userId),
            shapingWeek: weekProfile.week,
            preferredWorkspaceUri: user?.preferred_workspace_uri ?? null,
            shapingWeekProfile: toClientProgressionProfile(weekProfile.week),
            syncedCount: syncedRows.length,
            syncedAt: nowFn().toISOString(),
            tasks: syncedRows.map(dbRowToExtensionTask),
            availableTaskIds,
            resolvedTasks: resolvedRows.map((r) => ({
                task_id: r.task_id,
                status: r.status
            }))
        };
    }

    return {
        generateTasksForUser,
        replenishTasksForUser,
        triggerReplenishmentAsync,
        waitForInFlightReplenishment,
        handleProfileUpdated,
        getAvailableTasks,
        getTaskStatus,
        getTaskHistory,
        setTaskStatus,
        syncTasksForExtension
    };
}
