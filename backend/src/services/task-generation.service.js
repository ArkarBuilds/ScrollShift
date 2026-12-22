import {
    getShapingWeekProfile,
    resolveTaskDurationSec,
    selectTaskTypeForGeneration
} from "../config/shaping-weeks.js";
import { getCalendarBlocksForUser } from "../queries/calendar.queries.js";
import {
    getAvailableTasksForUser,
    getRecentPromptsForUser,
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
    nowFn = () => new Date()
}) {
    async function generateTasksForUser(
        db,
        { userId, count, taskType, force = false } = {}
    ) {
        const user = await getUserProfileById(db, userId);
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
            getTaskCountsForUser(db, userId),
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

        // Determine desired count based on available learning windows and inventory buffer.
        const windowTarget = upcomingWindows.length > 0
            ? Math.min(upcomingWindows.length, targetBufferSize)
            : targetBufferSize;
        const neededToFillBuffer = Math.max(0, windowTarget - counts.available);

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
        const batchCount = Math.min(5, remainingCapacity, Math.max(1, requestedCount));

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

    async function getAvailableTasks(db, { userId, limit, targetDomain, taskType }) {
        const rows = await getAvailableTasksForUser(db, { userId, limit, targetDomain, taskType });
        return {
            userId,
            count: rows.length,
            tasks: rows.map(dbRowToExtensionTask)
        };
    }

    async function getTaskStatus(db, { userId }) {
        const [user, counts, recentRows, upcomingWindows] = await Promise.all([
            getUserProfileById(db, userId),
            getTaskCountsForUser(db, userId),
            getTaskHistoryForUser(db, { userId, limit: 10 }),
            getCalendarBlocksForUser(db, {
                userId,
                from: nowFn().toISOString(),
                slotType: "Unallocated"
            })
        ]);

        const weekProfile = getShapingWeekProfile(user?.current_shaping_week || 1);

        return {
            userId,
            geminiConfigured: geminiService.isConfigured(),
            geminiModel: geminiService.getModel(),
            generationActive: Boolean(
                geminiService.isConfigured() && user?.target_domain && user?.skill_level
            ),
            shapingWeek: weekProfile.week,
            shapingWeekLabel: weekProfile.label,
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

        return {
            status: "updated",
            task: dbRowToExtensionTask(updated)
        };
    }

    async function syncTasksForExtension(db, { userId, limit = 10 }) {
        const rows = await getAvailableTasksForUser(db, { userId, limit });
        const taskIds = rows.map((r) => r.task_id);
        const syncedRows = taskIds.length > 0
            ? await markTasksAsSynced(db, { userId, taskIds })
            : [];

        return {
            status: "synced",
            userId,
            syncedCount: syncedRows.length,
            syncedAt: nowFn().toISOString(),
            tasks: syncedRows.map(dbRowToExtensionTask)
        };
    }

    return {
        generateTasksForUser,
        getAvailableTasks,
        getTaskStatus,
        getTaskHistory,
        setTaskStatus,
        syncTasksForExtension
    };
}
