// [Behavioural Progression] Shared progression resolver for the Chrome extension.
//
// Loaded by background.js via importScripts("progression-config.js") and usable
// in Node unit tests. The backend (`backend/src/config/shaping-weeks.js`) is the
// single authoritative source of truth and pushes `shapingWeekProfile` during sync
// and evaluation; these defaults provide safe offline fallback only when unreachable.

const FALLBACK_SHAPING_WEEK_PROFILES = Object.freeze({
    1: Object.freeze({
        week: 1,
        label: "Low-Friction Introduction",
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
        })
    }),
    2: Object.freeze({
        week: 2,
        label: "Increased Engagement",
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
        })
    }),
    3: Object.freeze({
        week: 3,
        label: "Stronger Intentionality",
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
        })
    }),
    4: Object.freeze({
        week: 4,
        label: "Productive Workspace Transition",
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
        })
    })
});

function normalizeExtensionShapingWeek(week = 1) {
    const numeric = Number(week);
    if (!Number.isFinite(numeric)) {
        return 1;
    }
    return Math.min(4, Math.max(1, Math.trunc(numeric)));
}

/**
 * Resolves the active progression configuration.
 * Always prefers the authoritative backend-supplied profile when valid, and
 * fills missing fields or offline fallback from FALLBACK_SHAPING_WEEK_PROFILES.
 */
function resolveProgressionProfile({ shapingWeek = 1, backendProfile = null } = {}) {
    const resolvedWeek = normalizeExtensionShapingWeek(
        backendProfile && backendProfile.week !== undefined ? backendProfile.week : shapingWeek
    );
    const fallback = FALLBACK_SHAPING_WEEK_PROFILES[resolvedWeek];

    if (!backendProfile || typeof backendProfile !== "object") {
        return {
            ...fallback,
            recommendedTaskTypes: [...fallback.recommendedTaskTypes],
            reflection: { ...fallback.reflection },
            postTaskRouting: { ...fallback.postTaskRouting }
        };
    }

    const reflection =
        backendProfile.reflection && typeof backendProfile.reflection === "object"
            ? { ...fallback.reflection, ...backendProfile.reflection }
            : { ...fallback.reflection };

    const postTaskRouting =
        backendProfile.postTaskRouting && typeof backendProfile.postTaskRouting === "object"
            ? { ...fallback.postTaskRouting, ...backendProfile.postTaskRouting }
            : { ...fallback.postTaskRouting };

    return {
        ...fallback,
        ...backendProfile,
        week: resolvedWeek,
        recommendedTaskTypes:
            Array.isArray(backendProfile.recommendedTaskTypes) && backendProfile.recommendedTaskTypes.length > 0
                ? [...backendProfile.recommendedTaskTypes]
                : [...fallback.recommendedTaskTypes],
        reflection,
        postTaskRouting
    };
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        FALLBACK_SHAPING_WEEK_PROFILES,
        normalizeExtensionShapingWeek,
        resolveProgressionProfile
    };
}
