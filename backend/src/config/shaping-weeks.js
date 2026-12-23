/**
 * Centralized, configurable Four-Week Behavioural-Shaping Model (WP2 E3 & CP1 Table 3.6).
 *
 * A single shared task-generation pipeline reads these week-dependent parameters
 * rather than splitting into four separate generators.
 */

export const SUPPORTED_TASK_TYPES = Object.freeze([
    "concept_recall",
    "multiple_choice",
    "code_reading",
    "output_prediction",
    "fill_in_blank",
    "bug_fix",
    "logic_exercise"
]);

export const SUPPORTED_SKILL_LEVELS = Object.freeze([
    "beginner",
    "intermediate",
    "advanced"
]);

export const SHAPING_WEEK_PROFILES = Object.freeze({
    1: Object.freeze({
        week: 1,
        label: "Low-Friction Introduction",
        skillTierPrefix: "Week_1_Recall",
        difficulty: "easy",
        defaultDurationSec: 15,
        minDurationSec: 15,
        maxDurationSec: 25,
        recommendedTaskTypes: Object.freeze(["multiple_choice", "concept_recall"]),
        includeReflectionPrompt: false,
        workspaceTransitionMode: "dual_choice",
        reflection: Object.freeze({
            enabled: false,
            thresholdMin: null,
            thresholdMs: null,
            requireTaskPivot: false,
            mode: "disabled"
        }),
        postTaskRouting: Object.freeze({
            mode: "dual_choice",
            primaryAction: "open_vscode",
            allowContinueBrowsing: true,
            requireWrittenJustification: false,
            persistChoiceAcrossReload: false,
            handoffToWorkspace: false
        }),
        promptGuidance:
            "Keep cognitive friction very low. Focus on quick syntax or concept recognition that takes ~15 seconds and builds initial momentum."
    }),
    2: Object.freeze({
        week: 2,
        label: "Increased Engagement",
        skillTierPrefix: "Week_2_Analysis",
        difficulty: "easy",
        defaultDurationSec: 30,
        minDurationSec: 20,
        maxDurationSec: 40,
        recommendedTaskTypes: Object.freeze(["code_reading", "output_prediction"]),
        includeReflectionPrompt: false,
        workspaceTransitionMode: "dual_choice",
        reflection: Object.freeze({
            enabled: true,
            thresholdMin: 15,
            thresholdMs: 15 * 60 * 1000,
            requireTaskPivot: false,
            mode: "prompt_15m"
        }),
        postTaskRouting: Object.freeze({
            mode: "dual_choice",
            primaryAction: "open_vscode",
            allowContinueBrowsing: true,
            requireWrittenJustification: false,
            persistChoiceAcrossReload: false,
            handoffToWorkspace: false
        }),
        promptGuidance:
            "Require active analytical reading of a concise 3-6 line code snippet and exact output or behaviour prediction (~30 seconds)."
    }),
    3: Object.freeze({
        week: 3,
        label: "Stronger Intentionality",
        skillTierPrefix: "Week_3_Construction",
        difficulty: "medium",
        defaultDurationSec: 45,
        minDurationSec: 30,
        maxDurationSec: 55,
        recommendedTaskTypes: Object.freeze(["fill_in_blank", "code_reading"]),
        includeReflectionPrompt: true,
        workspaceTransitionMode: "written_intent",
        reflection: Object.freeze({
            enabled: true,
            thresholdMin: 10,
            thresholdMs: 10 * 60 * 1000,
            requireTaskPivot: false,
            mode: "prompt_10m"
        }),
        postTaskRouting: Object.freeze({
            mode: "written_intent",
            primaryAction: "open_vscode",
            allowContinueBrowsing: true,
            requireWrittenJustification: true,
            persistChoiceAcrossReload: true,
            handoffToWorkspace: false
        }),
        promptGuidance:
            "Require constructing missing syntax or logic in a short code snippet (~45 seconds) and include a brief reflection_prompt encouraging intentional practice."
    }),
    4: Object.freeze({
        week: 4,
        label: "Productive Workspace Transition",
        skillTierPrefix: "Week_4_Synthesis",
        difficulty: "hard",
        defaultDurationSec: 60,
        minDurationSec: 45,
        maxDurationSec: 60,
        recommendedTaskTypes: Object.freeze(["bug_fix", "logic_exercise"]),
        includeReflectionPrompt: true,
        workspaceTransitionMode: "workspace_handoff",
        reflection: Object.freeze({
            enabled: true,
            thresholdMin: 10,
            thresholdMs: 10 * 60 * 1000,
            requireTaskPivot: true,
            mode: "prompt_10m_task_pivot"
        }),
        postTaskRouting: Object.freeze({
            mode: "workspace_handoff",
            primaryAction: "workspace_handoff",
            allowContinueBrowsing: true,
            requireWrittenJustification: false,
            persistChoiceAcrossReload: false,
            handoffToWorkspace: true
        }),
        promptGuidance:
            "Present a realistic 4-8 line bug-fixing or logic-synthesis challenge (~60 seconds) with a reflection_prompt that bridges naturally into opening VS Code."
    })
});

export function normalizeShapingWeek(week = 1) {
    const numeric = Number(week);
    if (!Number.isFinite(numeric)) {
        return 1;
    }
    return Math.min(4, Math.max(1, Math.trunc(numeric)));
}

export function getShapingWeekProfile(week = 1) {
    return SHAPING_WEEK_PROFILES[normalizeShapingWeek(week)];
}

export function toClientProgressionProfile(week = 1) {
    const profile = getShapingWeekProfile(week);
    return {
        week: profile.week,
        label: profile.label,
        difficulty: profile.difficulty,
        defaultDurationSec: profile.defaultDurationSec,
        minDurationSec: profile.minDurationSec,
        maxDurationSec: profile.maxDurationSec,
        recommendedTaskTypes: [...profile.recommendedTaskTypes],
        includeReflectionPrompt: profile.includeReflectionPrompt,
        workspaceTransitionMode: profile.workspaceTransitionMode,
        reflection: { ...profile.reflection },
        postTaskRouting: { ...profile.postTaskRouting }
    };
}

export function resolveTaskDurationSec({ shapingWeek, preferredDurationSec, availableMinutes }) {
    const profile = getShapingWeekProfile(shapingWeek);
    let duration = preferredDurationSec ?? profile.defaultDurationSec;

    // Never exceed NFR-06 bounds (15–60 seconds) or the available window.
    const availableSec =
        typeof availableMinutes === "number" && Number.isFinite(availableMinutes) && availableMinutes > 0
            ? Math.floor(availableMinutes * 60)
            : 60;

    duration = Math.min(60, Math.max(15, Math.round(duration)));
    duration = Math.min(duration, Math.max(15, availableSec));
    return duration;
}

export function selectTaskTypeForGeneration({ shapingWeek, requestedTaskType, preferredTaskTypes }) {
    if (requestedTaskType && SUPPORTED_TASK_TYPES.includes(requestedTaskType)) {
        return requestedTaskType;
    }

    const profile = getShapingWeekProfile(shapingWeek);

    if (Array.isArray(preferredTaskTypes) && preferredTaskTypes.length > 0) {
        const validPreferred = preferredTaskTypes.filter((t) => SUPPORTED_TASK_TYPES.includes(t));
        const matchingWeek = validPreferred.find((t) => profile.recommendedTaskTypes.includes(t));
        if (matchingWeek) {
            return matchingWeek;
        }
        if (validPreferred.length > 0) {
            return validPreferred[0];
        }
    }

    return profile.recommendedTaskTypes[0];
}
