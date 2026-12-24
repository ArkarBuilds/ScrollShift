// [Session Mgmt] Unit tests for the pure session rules.
// Run with: node --test tests/session-manager.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const {
    SESSION_CONFIG,
    INTERVENTION_STATUS,
    createEmptySessionState,
    drainPendingT1Telemetry,
    evaluateFeedEntry,
    recordFeedHeartbeat,
    recordFeedExit,
    resolveIntervention,
    resolvePostTaskChoice,
    resolveReflectionPrompt,
    attachPivotIntervention,
    recordFeedAttention,
    REFLECTION_CHOICE
} = require("../session-manager.js");

const MIN = 60 * 1000;
const TASK = { task_id: "task_1", prompt: "What is typeof null?", expected_answer: "\"object\"" };

// Small simulator that threads state through the pure functions like background.js does.
function createSimulator() {
    let state = createEmptySessionState();
    let sessionCounter = 0;
    const events = [];

    return {
        enter(tabId, feedType, now) {
            const result = evaluateFeedEntry(state, {
                tabId,
                feedType,
                now,
                candidateTask: TASK,
                newSessionId: `session_${++sessionCounter}`
            });
            state = result.state;
            events.push(...result.events);
            return result.decision;
        },
        heartbeat(tabId, feedType, now) {
            const result = recordFeedHeartbeat(state, { tabId, feedType, now });
            state = result.state;
            return result.registered;
        },
        // Heartbeats every 30 s from `from` (exclusive) to `to` (inclusive).
        browse(tabId, feedType, from, to) {
            for (let t = from + SESSION_CONFIG.HEARTBEAT_INTERVAL_MS; t <= to; t += SESSION_CONFIG.HEARTBEAT_INTERVAL_MS) {
                assert.equal(this.heartbeat(tabId, feedType, t), true, `heartbeat at ${t / MIN} min should be registered`);
            }
        },
        exit(tabId, now) {
            state = recordFeedExit(state, { tabId, now }).state;
        },
        resolve(outcome, now) {
            const session = state.session;
            const result = resolveIntervention(state, {
                sessionId: session.sessionId,
                taskId: session.intervention.taskId,
                outcome,
                now
            });
            state = result.state;
            events.push(...result.events);
            return result.accepted;
        },
        get state() { return state; },
        get events() { return events; }
    };
}

test("first entry starts a session and shows an intervention", () => {
    const sim = createSimulator();
    const decision = sim.enter(1, "YOUTUBE_SHORTS", 0);

    assert.equal(decision.showIntervention, true);
    assert.equal(decision.isNewSession, true);
    assert.equal(decision.sessionId, "session_1");
    assert.deepEqual(decision.task, TASK);
    assert.deepEqual(sim.events.map((e) => e.type), ["SESSION_STARTED", "INTERVENTION_PRESENTED"]);
});

test("navigating between Shorts only sends heartbeats and never re-prompts", () => {
    const sim = createSimulator();
    sim.enter(1, "YOUTUBE_SHORTS", 0);
    sim.resolve("completed", 15 * 1000);

    // 30 minutes of swiping: the content script only sends heartbeats while registered.
    sim.browse(1, "YOUTUBE_SHORTS", 0, 30 * MIN);

    assert.equal(sim.state.session.sessionId, "session_1");
    assert.equal(sim.events.filter((e) => e.type === "INTERVENTION_PRESENTED").length, 1);
});

test("reload after completing does not create a new session or intervention", () => {
    const sim = createSimulator();
    sim.enter(1, "YOUTUBE_SHORTS", 0);
    sim.resolve("completed", 10 * 1000);
    sim.browse(1, "YOUTUBE_SHORTS", 0, 5 * MIN);

    // Reload: pagehide exit, then a fresh content script enters again.
    sim.exit(1, 5 * MIN + 1000);
    const decision = sim.enter(1, "YOUTUBE_SHORTS", 5 * MIN + 3000);

    assert.equal(decision.showIntervention, false);
    assert.equal(decision.sessionId, "session_1");
});

test("reload while the task is pending shows the SAME task without a new presentation", () => {
    const sim = createSimulator();
    sim.enter(1, "INSTAGRAM_REELS", 0);

    sim.exit(1, 5 * 1000);
    const decision = sim.enter(1, "INSTAGRAM_REELS", 7 * 1000);

    assert.equal(decision.showIntervention, true);
    assert.equal(decision.resumed, true);
    assert.equal(decision.sessionId, "session_1");
    assert.deepEqual(decision.task, TASK);
    assert.equal(sim.events.filter((e) => e.type === "INTERVENTION_PRESENTED").length, 1);
    assert.equal(sim.events.filter((e) => e.type === "INTERVENTION_RESUMED").length, 1);
});

test("reload with a lost exit message (same tab id) still keeps the session", () => {
    const sim = createSimulator();
    sim.enter(1, "TIKTOK_FEED", 0);
    sim.resolve("dismissed", 5 * 1000);
    sim.browse(1, "TIKTOK_FEED", 0, 2 * MIN);

    const decision = sim.enter(1, "TIKTOK_FEED", 2 * MIN + 2000);

    assert.equal(decision.showIntervention, false);
    assert.equal(decision.sessionId, "session_1");
});

test("completed and dismissed tasks never reappear in the same session", () => {
    for (const outcome of ["completed", "dismissed"]) {
        const sim = createSimulator();
        sim.enter(1, "REDDIT_FEED", 0);
        assert.equal(sim.resolve(outcome, 20 * 1000), true);

        sim.exit(1, 1 * MIN);
        const decision = sim.enter(1, "REDDIT_FEED", 4 * MIN);

        assert.equal(decision.showIntervention, false, `${outcome} task must not reappear`);
        // A second outcome for the same intervention is rejected.
        assert.equal(sim.resolve("completed", 5 * MIN), false);
    }
});

test("dismissal is recorded separately and never as a completion", () => {
    const sim = createSimulator();
    sim.enter(1, "YOUTUBE_SHORTS", 0);
    sim.resolve("dismissed", 4000);

    const types = sim.events.map((e) => e.type);
    assert.ok(types.includes("TASK_DISMISSED"));
    assert.ok(!types.includes("TASK_COMPLETED"));
    assert.equal(sim.state.session.intervention.status, "dismissed");
});

test("leaving briefly and returning within 10 minutes keeps the session", () => {
    const sim = createSimulator();
    sim.enter(1, "YOUTUBE_SHORTS", 0);
    sim.resolve("completed", 15 * 1000);
    sim.exit(1, 2 * MIN);

    const decision = sim.enter(1, "YOUTUBE_SHORTS", 11 * MIN); // 9 minutes away

    assert.equal(decision.showIntervention, false);
    assert.equal(decision.sessionId, "session_1");
});

test("exactly 10 minutes away keeps the session; just over 10 minutes starts a new one", () => {
    const atLimit = createSimulator();
    atLimit.enter(1, "YOUTUBE_SHORTS", 0);
    atLimit.resolve("completed", 1000);
    atLimit.exit(1, 1 * MIN);
    assert.equal(atLimit.enter(1, "YOUTUBE_SHORTS", 11 * MIN).isNewSession, false);

    const overLimit = createSimulator();
    overLimit.enter(1, "YOUTUBE_SHORTS", 0);
    overLimit.resolve("completed", 1000);
    overLimit.exit(1, 1 * MIN);
    const decision = overLimit.enter(1, "YOUTUBE_SHORTS", 11 * MIN + 1);
    assert.equal(decision.isNewSession, true);
    assert.equal(decision.showIntervention, true);
    assert.equal(overLimit.events.at(-2).reason, "inactivity");
});

test("returning to a tab that was hidden for more than 10 minutes is a new session", () => {
    const sim = createSimulator();
    sim.enter(1, "INSTAGRAM_REELS", 0);
    sim.resolve("completed", 1000);
    sim.exit(1, 3 * MIN); // visibilitychange -> hidden

    const decision = sim.enter(1, "INSTAGRAM_REELS", 14 * MIN); // shown again 11 min later

    assert.equal(decision.isNewSession, true);
    assert.equal(decision.showIntervention, true);
});

test("9-minute repeated returns cannot keep a session alive past 60 minutes", () => {
    const sim = createSimulator();
    const firstDecision = sim.enter(1, "YOUTUBE_SHORTS", 0);
    assert.equal(firstDecision.isNewSession, true);
    sim.resolve("completed", 15 * 1000);

    // Pattern: watch 1 minute, leave for 9 minutes, come back. Repeat.
    let t = 0;
    const returns = [];
    while (t < 70 * MIN) {
        sim.exit(1, t + 1 * MIN);
        t += 10 * MIN;
        const decision = sim.enter(1, "YOUTUBE_SHORTS", t);
        returns.push({ minute: t / MIN, isNewSession: decision.isNewSession, show: decision.showIntervention });
        if (!decision.isNewSession) {
            continue;
        }
        sim.resolve("completed", t + 15 * 1000);
    }

    // Returns at 10..50 min stay in session 1; the return at 60 min hits the max duration.
    for (const r of returns.filter((r) => r.minute < 60)) {
        assert.equal(r.isNewSession, false, `return at ${r.minute} min should keep the session`);
        assert.equal(r.show, false);
    }
    const at60 = returns.find((r) => r.minute === 60);
    assert.equal(at60.isNewSession, true, "return at 60 min must start a new session");
    assert.equal(at60.show, true);
    assert.equal(sim.events.filter((e) => e.type === "SESSION_STARTED").at(-1).reason, "max_duration");

    // The new session restarts the 60-minute clock: the 70-minute return stays in session 2.
    const at70 = returns.find((r) => r.minute === 70);
    assert.equal(at70.isNewSession, false);
});

test("continuous browsing past 60 minutes never triggers an overlay; the next entry does", () => {
    const sim = createSimulator();
    sim.enter(1, "TIKTOK_FEED", 0);
    sim.resolve("completed", 15 * 1000);

    // 90 minutes of uninterrupted browsing: heartbeats only, no decisions are made.
    sim.browse(1, "TIKTOK_FEED", 0, 90 * MIN);
    assert.equal(sim.state.session.sessionId, "session_1");
    assert.equal(sim.state.session.startedAt, 0, "heartbeats must not reset startedAt");

    // Next qualifying entry (e.g. a reload) after the 60-minute limit starts a new session.
    sim.exit(1, 90 * MIN + 500);
    const decision = sim.enter(1, "TIKTOK_FEED", 90 * MIN + 2000);
    assert.equal(decision.isNewSession, true);
    assert.equal(decision.showIntervention, true);
});

test("multi-tab: one tab leaving does not mark the user away while another feed tab is visible", () => {
    const sim = createSimulator();
    sim.enter("A", "YOUTUBE_SHORTS", 0);
    sim.resolve("completed", 15 * 1000);
    sim.enter("B", "INSTAGRAM_REELS", 1 * MIN);

    // Tab A leaves Shorts. Tab B keeps showing Reels for 20 minutes.
    sim.exit("A", 2 * MIN);
    assert.deepEqual(Object.keys(sim.state.activeTabs), ["B"]);
    sim.browse("B", "INSTAGRAM_REELS", 2 * MIN, 22 * MIN);

    // Tab A returns 20 minutes after leaving: still the same session.
    const decision = sim.enter("A", "YOUTUBE_SHORTS", 22 * MIN);
    assert.equal(decision.isNewSession, false);
    assert.equal(decision.showIntervention, false);
});

test("multi-tab: away time is measured from when the LAST feed tab left", () => {
    const makeSim = () => {
        const sim = createSimulator();
        sim.enter("A", "YOUTUBE_SHORTS", 0);
        sim.resolve("completed", 15 * 1000);
        sim.enter("B", "INSTAGRAM_REELS", 30 * 1000);
        sim.exit("A", 1 * MIN);
        sim.browse("B", "INSTAGRAM_REELS", 30 * 1000, 20 * MIN);
        sim.exit("B", 20 * MIN);
        return sim;
    };

    // 5 minutes after the last tab left -> same session.
    assert.equal(makeSim().enter("A", "YOUTUBE_SHORTS", 25 * MIN).isNewSession, false);
    // 11 minutes after the last tab left -> new session.
    assert.equal(makeSim().enter("A", "YOUTUBE_SHORTS", 31 * MIN).isNewSession, true);
});

test("multi-tab: a pending intervention is shown again when a second feed tab opens", () => {
    const sim = createSimulator();
    sim.enter("A", "YOUTUBE_SHORTS", 0);
    const decision = sim.enter("B", "REDDIT_FEED", 1 * MIN);

    assert.equal(decision.showIntervention, true);
    assert.equal(decision.resumed, true);
    assert.equal(decision.sessionId, "session_1");
});

test("a crashed tab that stops reporting is pruned and does not keep the user active", () => {
    const sim = createSimulator();
    sim.enter("A", "YOUTUBE_SHORTS", 0);
    sim.resolve("completed", 15 * 1000);
    // Tab A crashes at minute 0: no heartbeats, no exit message.

    const decision = sim.enter("B", "TIKTOK_FEED", 30 * MIN);

    assert.equal(decision.isNewSession, true);
    assert.deepEqual(Object.keys(sim.state.activeTabs), ["B"]);
});

test("heartbeat from an unknown or pruned tab asks the tab to re-enter", () => {
    const sim = createSimulator();
    assert.equal(sim.heartbeat("X", "YOUTUBE_SHORTS", 0), false);

    sim.enter("A", "YOUTUBE_SHORTS", 0);
    sim.resolve("completed", 1000);
    // Computer slept for 2 hours: the first heartbeat afterwards is rejected...
    assert.equal(sim.heartbeat("A", "YOUTUBE_SHORTS", 2 * 60 * MIN), false);
    // ...so the content script re-announces the entry, which starts a new session.
    assert.equal(sim.enter("A", "YOUTUBE_SHORTS", 2 * 60 * MIN + 100).isNewSession, true);
});

test("outcomes for an old session are rejected", () => {
    const sim = createSimulator();
    sim.enter(1, "YOUTUBE_SHORTS", 0);
    const oldSessionId = sim.state.session.sessionId;
    sim.exit(1, 1 * MIN);
    sim.enter(1, "YOUTUBE_SHORTS", 20 * MIN); // new session

    const result = resolveIntervention(sim.state, {
        sessionId: oldSessionId,
        taskId: TASK.task_id,
        outcome: "completed",
        now: 21 * MIN
    });
    assert.equal(result.accepted, false);
});

test("bypassed outcome is recorded separately and prevents duplicate resolution", () => {
    const sim = createSimulator();
    const entry = sim.enter(1, "YOUTUBE_SHORTS", 0);

    const bypassed = resolveIntervention(sim.state, {
        sessionId: entry.sessionId,
        taskId: TASK.task_id,
        outcome: "bypassed",
        now: 5000
    });
    assert.equal(bypassed.accepted, true);
    assert.equal(bypassed.events[0].type, "TASK_BYPASSED");

    // Repeated bypass or completion in the same session is rejected
    const dup = resolveIntervention(bypassed.state, {
        sessionId: entry.sessionId,
        taskId: TASK.task_id,
        outcome: "completed",
        now: 6000
    });
    assert.equal(dup.accepted, false);
});

test("Week 3 post-task choice persists across feed re-entry until justification is resolved", () => {
    const sim = createSimulator();
    const entry = sim.enter(1, "YOUTUBE_SHORTS", 0);

    const completed = resolveIntervention(sim.state, {
        sessionId: entry.sessionId,
        taskId: TASK.task_id,
        outcome: "completed",
        now: 5000,
        requirePostTaskChoice: true,
        shapingWeek: 3,
        postTaskData: { targetWorkspaceUri: "vscode://" }
    });
    assert.equal(completed.accepted, true);
    assert.equal(completed.state.session.intervention.postTaskPending, true);

    // Closing/reloading within the session re-presents the Week 3 post-task choice
    const reentry = evaluateFeedEntry(completed.state, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 10000,
        candidateTask: null,
        newSessionId: "unused"
    });
    assert.equal(reentry.decision.showIntervention, true);
    assert.equal(reentry.decision.postTaskPending, true);
    assert.equal(reentry.decision.shapingWeek, 3);

    // Resolving the post-task choice clears postTaskPending
    const postResolved = resolvePostTaskChoice(reentry.state, {
        sessionId: entry.sessionId,
        taskId: TASK.task_id,
        action: "continue_browsing",
        justificationText: "Checking documentation link before coding.",
        now: 12000
    });
    assert.equal(postResolved.accepted, true);
    assert.equal(postResolved.events[0].type, "POST_TASK_ACTION");

    const afterDone = evaluateFeedEntry(postResolved.state, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 15000,
        candidateTask: null,
        newSessionId: "unused"
    });
    assert.equal(afterDone.decision.showIntervention, false);
});

test("WP3 Batch 3: continuous streak tracking, Week 1-4 thresholds, leaving feed, multi-tab no double-count, and Week 4 pivot", () => {
    const { resolveProgressionProfile } = require("../progression-config.js");

    // Week 1: tracks continuous duration without displaying reflection
    const w1Ref = resolveProgressionProfile({ shapingWeek: 1 }).reflection;
    let s = createEmptySessionState();
    let res = evaluateFeedEntry(s, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 0,
        candidateTask: TASK,
        newSessionId: "s1",
        reflectionConfig: w1Ref
    });
    s = resolveIntervention(res.state, {
        sessionId: "s1",
        taskId: TASK.task_id,
        outcome: "completed",
        now: 10_000
    }).state;

    for (let t = 30_000; t <= 20 * MIN; t += 30_000) {
        const hb = recordFeedHeartbeat(s, {
            tabId: 1,
            feedType: "YOUTUBE_SHORTS",
            now: t,
            reflectionConfig: w1Ref
        });
        s = hb.state;
        assert.equal(hb.reflectionDecision, null);
    }
    // The 10 s spent solving the micro-task is not scrolling time.
    assert.equal(s.reflectionStreak.continuousMs, 20 * MIN - 10_000);

    // Week 2: triggers reflection at 15 minutes and does NOT trigger repeatedly in same streak
    const w2Ref = resolveProgressionProfile({ shapingWeek: 2 }).reflection;
    let s2 = createEmptySessionState();
    let e2 = evaluateFeedEntry(s2, {
        tabId: 1,
        feedType: "INSTAGRAM_REELS",
        now: 0,
        candidateTask: TASK,
        newSessionId: "s2",
        reflectionConfig: w2Ref
    });
    s2 = resolveIntervention(e2.state, {
        sessionId: "s2",
        taskId: TASK.task_id,
        outcome: "completed",
        now: 5000
    }).state;

    let triggeredAt = null;
    for (let t = 30_000; t <= 16 * MIN; t += 30_000) {
        if (t === 60_000) {
            // Multi-tab: tab 2 opens at t=60_000 while tab 1 is active -> no double accumulation
            s2 = evaluateFeedEntry(s2, {
                tabId: 2,
                feedType: "TIKTOK_FEED",
                now: 60_000,
                candidateTask: null,
                newSessionId: "unused",
                reflectionConfig: w2Ref
            }).state;
        }
        const hb1 = recordFeedHeartbeat(s2, {
            tabId: 1,
            feedType: "INSTAGRAM_REELS",
            now: t,
            reflectionConfig: w2Ref,
            newReflectionId: "ref-w2"
        });
        s2 = hb1.state;
        if (t >= 60_000) {
            const hb2 = recordFeedHeartbeat(s2, {
                tabId: 2,
                feedType: "TIKTOK_FEED",
                now: t + 1000,
                reflectionConfig: w2Ref,
                newReflectionId: "ref-w2-dup"
            });
            s2 = hb2.state;
        }
        if (hb1.reflectionDecision && !hb1.reflectionDecision.resumed && triggeredAt === null) {
            triggeredAt = t;
        }
    }
    // 15 minutes of scrolling after the 5 s micro-task, seen at the next 30 s heartbeat.
    assert.equal(triggeredAt, 15 * MIN + 30_000);

    // Respond with intentional browsing, then ensure further heartbeats do NOT trigger again
    const respondedW2 = resolveReflectionPrompt(s2, {
        reflectionId: "ref-w2",
        choice: REFLECTION_CHOICE.INTENTIONAL,
        now: 15 * MIN + 5000
    });
    assert.equal(respondedW2.accepted, true);
    const hbAfter = recordFeedHeartbeat(respondedW2.state, {
        tabId: 1,
        feedType: "INSTAGRAM_REELS",
        now: 16 * MIN + 30_000,
        reflectionConfig: w2Ref
    });
    assert.equal(hbAfter.reflectionDecision, null);

    // Leaving target feeds stops continuous accumulation; returning after >60s gap resets cleanly
    let leftState = recordFeedExit(hbAfter.state, { tabId: 1, now: 17 * MIN }).state;
    // Tab 2 still open until 17m+30s -> exit tab 2
    leftState = recordFeedExit(leftState, { tabId: 2, now: 17 * MIN + 30_000 }).state;
    const msAtExit = leftState.reflectionStreak.continuousMs;
    assert.equal(leftState.reflectionStreak.lastTickAt, null);

    // Return 5 minutes later -> resets continuous streak cleanly instead of adding away time
    const returned = evaluateFeedEntry(leftState, {
        tabId: 3,
        feedType: "YOUTUBE_SHORTS",
        now: 22 * MIN + 30_000,
        candidateTask: null,
        newSessionId: "s2",
        reflectionConfig: w2Ref
    });
    assert.equal(returned.state.reflectionStreak.continuousMs, 0);
    assert.notEqual(msAtExit, returned.state.reflectionStreak.continuousMs);

    // Week 4: triggers at 10 minutes and requires task_pivot (rejects intentional_browsing)
    const w4Ref = resolveProgressionProfile({ shapingWeek: 4 }).reflection;
    let s4 = createEmptySessionState();
    let e4 = evaluateFeedEntry(s4, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 0,
        candidateTask: TASK,
        newSessionId: "s4",
        reflectionConfig: w4Ref
    });
    s4 = resolveIntervention(e4.state, {
        sessionId: "s4",
        taskId: TASK.task_id,
        outcome: "completed",
        now: 5000
    }).state;

    // The first 5 s were the micro-task, so 10 minutes of scrolling is reached one heartbeat later.
    for (let t = 30_000; t <= 10 * MIN + 30_000; t += 30_000) {
        s4 = recordFeedHeartbeat(s4, {
            tabId: 1,
            feedType: "YOUTUBE_SHORTS",
            now: t,
            reflectionConfig: w4Ref,
            newReflectionId: "ref-w4"
        }).state;
    }
    assert.equal(s4.reflectionStreak.promptPending, true);
    assert.equal(s4.reflectionStreak.activePrompt.requireTaskPivot, true);

    const rejectedW4 = resolveReflectionPrompt(s4, {
        reflectionId: "ref-w4",
        choice: REFLECTION_CHOICE.INTENTIONAL,
        now: 10 * MIN + 32_000
    });
    assert.equal(rejectedW4.accepted, false);
    assert.equal(rejectedW4.error, "WEEK4_TASK_PIVOT_REQUIRED");

    const acceptedW4 = resolveReflectionPrompt(s4, {
        reflectionId: "ref-w4",
        choice: REFLECTION_CHOICE.TASK_PIVOT,
        now: 10 * MIN + 33_000
    });
    assert.equal(acceptedW4.accepted, true);
    const pivoted = attachPivotIntervention(acceptedW4.state, {
        task: TASK,
        feedType: "YOUTUBE_SHORTS",
        now: 10 * MIN + 33_000,
        newSessionId: "s4-pivot"
    });
    assert.equal(pivoted.state.session.intervention.status, "pending");
});

test("WP3 Batch 5: T1 distraction duration tracks non-blocking browsing without multi-tab double-counting and drains idempotently, while T2 tracks real completed attempt duration only", () => {
    const {
        resolveProgressionProfile
    } = require("../progression-config.js");
    const ref = resolveProgressionProfile({ shapingWeek: 1 }).reflection;

    // 1. Entry with pending intervention: waiting 45s before completing counts 45s of T2, 0s of T1
    let state = createEmptySessionState();
    const entered = evaluateFeedEntry(state, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 0,
        candidateTask: TASK,
        newSessionId: "s-t12",
        reflectionConfig: ref
    });
    state = entered.state;
    assert.equal(state.telemetry.t1PendingMs, 0);

    // Heartbeat while pending must not accumulate T1 distraction time
    state = recordFeedHeartbeat(state, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 30_000,
        reflectionConfig: ref
    }).state;
    assert.equal(state.telemetry.t1PendingMs, 0);

    // Complete task at t=45_000 -> practiceDurationMs = 45_000 (not estimated_duration_sec = 15s)
    const completed = resolveIntervention(state, {
        sessionId: "s-t12",
        taskId: TASK.task_id,
        outcome: INTERVENTION_STATUS.COMPLETED,
        now: 45_000
    });
    assert.equal(completed.accepted, true);
    assert.equal(completed.events[0].practiceDurationMs, 45_000);
    state = completed.state;

    // Duplicate completion attempt rejected -> 0 extra T2
    const dup = resolveIntervention(state, {
        sessionId: "s-t12",
        taskId: TASK.task_id,
        outcome: INTERVENTION_STATUS.COMPLETED,
        now: 50_000
    });
    assert.equal(dup.accepted, false);

    // Open second feed tab while scrolling -> no double-counting of T1
    state = recordFeedHeartbeat(state, {
        tabId: 1,
        feedType: "YOUTUBE_SHORTS",
        now: 75_000,
        reflectionConfig: ref
    }).state;
    state = evaluateFeedEntry(state, {
        tabId: 2,
        feedType: "TIKTOK_FEED",
        now: 75_000,
        candidateTask: TASK,
        newSessionId: "ignored",
        reflectionConfig: ref
    }).state;
    state = recordFeedHeartbeat(state, {
        tabId: 2,
        feedType: "TIKTOK_FEED",
        now: 105_000,
        reflectionConfig: ref
    }).state;

    // Exit tab 1 (tab 2 stays active) -> T1 accumulated is 60_000ms (105_000 - 45_000)
    state = recordFeedExit(state, { tabId: 1, now: 105_000 }).state;
    state = recordFeedExit(state, { tabId: 2, now: 165_000 }).state;
    assert.equal(state.telemetry.t1PendingMs, 120_000);

    // Drain once -> 2.00 min T1; draining a second time emits null (no duplicate telemetry)
    const firstDrain = drainPendingT1Telemetry(state, { minDurationMs: 1000, now: 165_000 });
    assert.equal(firstDrain.sessionPayload.t1DistractionMin, 2);
    assert.equal(firstDrain.sessionPayload.t2EducationalMin, 0);
    const secondDrain = drainPendingT1Telemetry(firstDrain.state, { minDurationMs: 1000, now: 165_000 });
    assert.equal(secondDrain.sessionPayload, null);

    // Bypassed/dismissed task records 0 practiceDurationMs
    const bypassed = resolveIntervention(
        evaluateFeedEntry(createEmptySessionState(), {
            tabId: 1,
            feedType: "INSTAGRAM_REELS",
            now: 0,
            candidateTask: TASK,
            newSessionId: "s-byp"
        }).state,
        {
            sessionId: "s-byp",
            taskId: TASK.task_id,
            outcome: INTERVENTION_STATUS.BYPASSED,
            now: 20_000
        }
    );
    assert.equal(bypassed.events[0].practiceDurationMs, 0);
});

// HIGH-19: only active, unobstructed, focused feed time counts.
const SHORTS = "YOUTUBE_SHORTS";
const SEC = 1000;

function measuredSession() {
    const state = evaluateFeedEntry(createEmptySessionState(), {
        tabId: 1, feedType: SHORTS, now: 0, candidateTask: TASK, newSessionId: "m1", focused: true, overlayOpen: false
    }).state;
    return resolveIntervention(state, { sessionId: "m1", taskId: TASK.task_id, outcome: "completed", now: 20 * SEC }).state;
}
const beat = (state, now, extra = {}) =>
    recordFeedHeartbeat(state, { tabId: 1, feedType: SHORTS, now, focused: true, overlayOpen: false, ...extra }).state;
const attend = (state, now, focused, overlayOpen = false, tabId = 1) =>
    recordFeedAttention(state, { tabId, focused, overlayOpen, now }).state;
const t1 = (state) => state.telemetry.t1PendingMs;
const scrolled = (state) => state.reflectionStreak.continuousMs;

test("HIGH-19: T1 and the scroll streak exclude the micro-task, then count", () => {
    let state = measuredSession();
    assert.equal(t1(state), 0);
    state = beat(state, 50 * SEC);
    assert.equal(t1(state), 30 * SEC);
    assert.equal(scrolled(state), 30 * SEC);
});

test("HIGH-19: losing window focus pauses counting and returning resumes it in the same session", () => {
    let state = beat(measuredSession(), 30 * SEC);
    state = attend(state, 35 * SEC, false); // 15 s counted
    state = beat(state, 60 * SEC, { focused: false });
    state = beat(state, 90 * SEC, { focused: false });
    assert.equal(t1(state), 15 * SEC);
    state = attend(state, 100 * SEC, true);
    state = beat(state, 120 * SEC);
    assert.equal(t1(state), 35 * SEC);
    assert.equal(scrolled(state), 35 * SEC);
    assert.equal(state.session.sessionId, "m1");
});

test("HIGH-19: an overlay left on screen after completion is not feed time", () => {
    let state = attend(measuredSession(), 20 * SEC, true, true);
    state = beat(state, 50 * SEC, { overlayOpen: true });
    assert.equal(t1(state), 0);
    state = attend(state, 60 * SEC, true, false);
    state = beat(state, 80 * SEC);
    assert.equal(t1(state), 20 * SEC);
});

test("HIGH-19: a Week 3 justification prompt pauses counting until it is answered", () => {
    let state = evaluateFeedEntry(createEmptySessionState(), {
        tabId: 1, feedType: SHORTS, now: 0, candidateTask: TASK, newSessionId: "w3"
    }).state;
    state = resolveIntervention(state, {
        sessionId: "w3", taskId: TASK.task_id, outcome: "completed", now: 10 * SEC,
        requirePostTaskChoice: true, shapingWeek: 3
    }).state;
    state = beat(state, 40 * SEC);
    assert.equal(t1(state), 0);
    state = resolvePostTaskChoice(state, {
        sessionId: "w3", taskId: TASK.task_id, action: "continue_browsing", now: 45 * SEC
    }).state;
    state = beat(state, 70 * SEC);
    assert.equal(t1(state), 25 * SEC);
});

test("HIGH-19: a reflection prompt pauses counting until it is answered", () => {
    const reflectionConfig = { enabled: true, thresholdMs: 60 * SEC };
    let state = beat(measuredSession(), 50 * SEC, { reflectionConfig });
    state = beat(state, 80 * SEC, { reflectionConfig, newReflectionId: "r1" });
    assert.equal(state.reflectionStreak.promptPending, true);
    assert.equal(t1(state), 60 * SEC);
    state = beat(state, 110 * SEC, { reflectionConfig });
    assert.equal(t1(state), 60 * SEC);
    state = resolveReflectionPrompt(state, {
        reflectionId: "r1", choice: REFLECTION_CHOICE.INTENTIONAL, now: 120 * SEC
    }).state;
    state = beat(state, 140 * SEC, { reflectionConfig });
    assert.equal(t1(state), 80 * SEC);
});

test("HIGH-19: switching tabs counts only the focused feed, and background tabs count nothing", () => {
    let state = beat(measuredSession(), 30 * SEC); // 10 s
    state = recordFeedExit(state, { tabId: 1, now: 40 * SEC }).state; // hidden: 20 s
    assert.equal(t1(state), 20 * SEC);
    state = evaluateFeedEntry(state, {
        tabId: 2, feedType: SHORTS, now: 200 * SEC, candidateTask: null, newSessionId: "x", focused: false
    }).state;
    state = recordFeedHeartbeat(state, { tabId: 2, feedType: SHORTS, now: 230 * SEC, focused: false }).state;
    assert.equal(t1(state), 20 * SEC);

    // A second window: one focused feed keeps counting, once.
    state = evaluateFeedEntry(state, {
        tabId: 3, feedType: SHORTS, now: 240 * SEC, candidateTask: null, newSessionId: "x", focused: true
    }).state;
    state = recordFeedHeartbeat(state, { tabId: 2, feedType: SHORTS, now: 250 * SEC, focused: false }).state;
    state = recordFeedHeartbeat(state, { tabId: 3, feedType: SHORTS, now: 260 * SEC, focused: true }).state;
    assert.equal(t1(state), 40 * SEC);
});
