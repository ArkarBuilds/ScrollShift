// [T3 Tracker] Unit tests for idle-aware VS Code T3 workspace tracking.
// Run with: node --test tests/t3-tracker.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const { createT3ActivityTracker } = require("../vscode-extension/tracker.js");

const SEC = 1000;
const MIN = 60 * 1000;

test("tracks active focused coding time and ignores idle time past 2 minutes", () => {
    const tracker = createT3ActivityTracker({
        idleThresholdMs: 2 * MIN,
        minFlushMs: 6 * SEC,
        initialFocused: true
    });

    // User types at t=0, t=1m, t=2m -> 2 min active
    tracker.onActivity(0);
    tracker.onActivity(1 * MIN);
    tracker.onActivity(2 * MIN);
    assert.equal(tracker.getState().accumulatedMs, 2 * MIN);

    // User stops typing for 10 minutes -> only up to +2m idle threshold is counted, remaining 8m is ignored
    tracker.tick(12 * MIN);
    assert.equal(tracker.getState().accumulatedMs, 4 * MIN);

    const session = tracker.drainSession(12 * MIN);
    assert.equal(session.t3WorkspaceMin, 4);
    assert.equal(session.wlrFlag, true);
    assert.equal(tracker.getState().accumulatedMs, 0);
});

test("pauses T3 tracking immediately when VS Code loses focus", () => {
    const tracker = createT3ActivityTracker({
        idleThresholdMs: 2 * MIN,
        minFlushMs: 6 * SEC,
        initialFocused: true
    });

    tracker.onActivity(0);
    tracker.onFocusChange(false, 90 * SEC); // 1.5 min active before switching windows
    assert.equal(tracker.getState().accumulatedMs, 90 * SEC);
    assert.equal(tracker.getState().isActive, false);

    // Time passes while unfocused -> zero T3 added
    tracker.tick(10 * MIN);
    assert.equal(tracker.getState().accumulatedMs, 90 * SEC);

    const session = tracker.drainSession(10 * MIN);
    assert.equal(session.t3WorkspaceMin, 1.5);
});
