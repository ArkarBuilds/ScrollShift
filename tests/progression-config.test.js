// [Behavioural Progression] Unit tests verifying centralised Week 1-4 configuration,
// reflection thresholds, post-task routing, invalid-week normalization, and backend parity.
// Run with: node --test tests/progression-config.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const {
    FALLBACK_SHAPING_WEEK_PROFILES,
    normalizeExtensionShapingWeek,
    resolveProgressionProfile
} = require("../progression-config.js");

test("normalizes invalid, missing, non-integer, and out-of-range shaping weeks safely", () => {
    assert.equal(normalizeExtensionShapingWeek(undefined), 1);
    assert.equal(normalizeExtensionShapingWeek(null), 1);
    assert.equal(normalizeExtensionShapingWeek("not-a-number"), 1);
    assert.equal(normalizeExtensionShapingWeek(NaN), 1);
    assert.equal(normalizeExtensionShapingWeek(0), 1);
    assert.equal(normalizeExtensionShapingWeek(-3), 1);
    assert.equal(normalizeExtensionShapingWeek(2.8), 2);
    assert.equal(normalizeExtensionShapingWeek("3"), 3);
    assert.equal(normalizeExtensionShapingWeek(99), 4);
});

test("defines exact Week 1-4 exercise types, durations, reflection thresholds, and post-task routing", () => {
    const w1 = FALLBACK_SHAPING_WEEK_PROFILES[1];
    assert.deepEqual(w1.recommendedTaskTypes, ["multiple_choice", "concept_recall"]);
    assert.equal(w1.defaultDurationSec, 15);
    assert.deepEqual(w1.reflection, {
        enabled: false,
        thresholdMin: null,
        thresholdMs: null,
        requireTaskPivot: false,
        mode: "disabled"
    });
    assert.equal(w1.postTaskRouting.mode, "dual_choice");
    assert.equal(w1.postTaskRouting.requireWrittenJustification, false);
    assert.equal(w1.postTaskRouting.handoffToWorkspace, false);

    const w2 = FALLBACK_SHAPING_WEEK_PROFILES[2];
    assert.deepEqual(w2.recommendedTaskTypes, ["code_reading", "output_prediction"]);
    assert.equal(w2.defaultDurationSec, 30);
    assert.deepEqual(w2.reflection, {
        enabled: true,
        thresholdMin: 15,
        thresholdMs: 15 * 60 * 1000,
        requireTaskPivot: false,
        mode: "prompt_15m"
    });
    assert.equal(w2.postTaskRouting.mode, "dual_choice");
    assert.equal(w2.postTaskRouting.requireWrittenJustification, false);

    const w3 = FALLBACK_SHAPING_WEEK_PROFILES[3];
    assert.deepEqual(w3.recommendedTaskTypes, ["fill_in_blank", "code_reading"]);
    assert.equal(w3.defaultDurationSec, 45);
    assert.deepEqual(w3.reflection, {
        enabled: true,
        thresholdMin: 10,
        thresholdMs: 10 * 60 * 1000,
        requireTaskPivot: false,
        mode: "prompt_10m"
    });
    assert.equal(w3.postTaskRouting.mode, "written_intent");
    assert.equal(w3.postTaskRouting.requireWrittenJustification, true);
    assert.equal(w3.postTaskRouting.persistChoiceAcrossReload, true);

    const w4 = FALLBACK_SHAPING_WEEK_PROFILES[4];
    assert.deepEqual(w4.recommendedTaskTypes, ["bug_fix", "logic_exercise"]);
    assert.equal(w4.defaultDurationSec, 60);
    assert.deepEqual(w4.reflection, {
        enabled: true,
        thresholdMin: 10,
        thresholdMs: 10 * 60 * 1000,
        requireTaskPivot: true,
        mode: "prompt_10m_task_pivot"
    });
    assert.equal(w4.postTaskRouting.mode, "workspace_handoff");
    assert.equal(w4.postTaskRouting.primaryAction, "workspace_handoff");
    assert.equal(w4.postTaskRouting.handoffToWorkspace, true);
});

test("extension fallback progression matches authoritative backend shaping-weeks.js exactly", async () => {
    const backendUrl = pathToFileURL(
        path.resolve(__dirname, "..", "backend", "src", "config", "shaping-weeks.js")
    ).href;
    const { getShapingWeekProfile, toClientProgressionProfile } = await import(backendUrl);

    assert.equal(getShapingWeekProfile("invalid").week, 1);
    assert.equal(getShapingWeekProfile(2.9).week, 2);
    assert.equal(getShapingWeekProfile(99).week, 4);

    for (let week = 1; week <= 4; week += 1) {
        const backendClientProfile = toClientProgressionProfile(week);
        const extensionFallback = resolveProgressionProfile({ shapingWeek: week });
        assert.deepEqual(extensionFallback, backendClientProfile);
    }
});

test("prefers authoritative backend progression profile over local fallback when present", () => {
    const resolved = resolveProgressionProfile({
        shapingWeek: 1,
        backendProfile: {
            week: 3,
            defaultDurationSec: 50,
            reflection: {
                enabled: true,
                thresholdMin: 12,
                thresholdMs: 12 * 60 * 1000,
                requireTaskPivot: false,
                mode: "custom"
            }
        }
    });

    assert.equal(resolved.week, 3);
    assert.equal(resolved.defaultDurationSec, 50);
    assert.equal(resolved.reflection.thresholdMin, 12);
    assert.equal(resolved.postTaskRouting.requireWrittenJustification, true);
});
