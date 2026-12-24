const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
    SCHEDULE_STATE,
    ENFORCEMENT_MODE,
    SCHEDULE_ENFORCER_CONFIG,
    buildScheduleCache,
    formatCommitmentTimeRange,
    isScheduleCacheUsable,
    evaluateScheduleEnforcement
} = require("../schedule-enforcer.js");

const ROOT_DIR = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// 1. Pure schedule-enforcer.js unit tests
// ---------------------------------------------------------------------------

test("schedule-enforcer distinguishes allocated, unallocated, and outside intervals accurately", () => {
    const syncTime = Date.parse("2026-12-23T00:00:00.000Z"); // 08:00 MYT
    const cache = buildScheduleCache({
        userId: "user-1",
        timezone: "Asia/Kuala_Lumpur",
        syncedAt: syncTime,
        blocks: [
            {
                event_id: "blk-alloc-1",
                start_time: "2026-12-23T02:00:00.000Z", // 10:00 MYT
                end_time: "2026-12-23T03:30:00.000Z",   // 11:30 MYT
                slot_type: "Allocated",
                buffer_applied: true,
                summary: "Should be stripped"
            },
            {
                event_id: "blk-unalloc-1",
                start_time: "2026-12-23T03:30:00.000Z", // 11:30 MYT
                end_time: "2026-12-23T05:00:00.000Z",   // 1:00 PM MYT
                slot_type: "Unallocated",
                buffer_applied: false
            }
        ]
    });

    // Unnecessary Google Calendar fields are stripped.
    assert.equal("summary" in cache.blocks[0], false);

    // 1. Inside Allocated commitment -> HARD_BLOCK
    const duringAllocated = evaluateScheduleEnforcement(cache, Date.parse("2026-12-23T02:45:00.000Z"), {
        expectedUserId: "user-1"
    });
    assert.equal(duringAllocated.mode, ENFORCEMENT_MODE.HARD_BLOCK);
    assert.equal(duringAllocated.scheduleState, SCHEDULE_STATE.ALLOCATED);
    assert.equal(duringAllocated.hardBlock, true);
    assert.equal(duringAllocated.commitment.eventId, "blk-alloc-1");
    assert.equal(duringAllocated.commitment.timeRangeLabel, "10:00 AM – 11:30 AM");

    // 2. Inside Unallocated learning window -> MICRO_TASK
    const duringUnallocated = evaluateScheduleEnforcement(cache, Date.parse("2026-12-23T04:00:00.000Z"), {
        expectedUserId: "user-1"
    });
    assert.equal(duringUnallocated.mode, ENFORCEMENT_MODE.MICRO_TASK);
    assert.equal(duringUnallocated.scheduleState, SCHEDULE_STATE.UNALLOCATED);
    assert.equal(duringUnallocated.hardBlock, false);
    assert.equal(duringUnallocated.commitment, null);

    // 3. Outside configured blocks -> MICRO_TASK
    const outsideSchedule = evaluateScheduleEnforcement(cache, Date.parse("2026-12-23T01:00:00.000Z"), {
        expectedUserId: "user-1"
    });
    assert.equal(outsideSchedule.mode, ENFORCEMENT_MODE.MICRO_TASK);
    assert.equal(outsideSchedule.scheduleState, SCHEDULE_STATE.OUTSIDE);
    assert.equal(outsideSchedule.hardBlock, false);
});

test("schedule-enforcer respects exact half-open boundaries [startMs, endMs)", () => {
    const startMs = Date.parse("2026-12-23T02:00:00.000Z");
    const endMs = Date.parse("2026-12-23T03:00:00.000Z");
    const cache = buildScheduleCache({
        userId: "user-1",
        timezone: "Asia/Kuala_Lumpur",
        syncedAt: startMs - 60_000,
        blocks: [
            {
                event_id: "blk-bound",
                start_time: new Date(startMs).toISOString(),
                end_time: new Date(endMs).toISOString(),
                slot_type: "Allocated",
                buffer_applied: true
            }
        ]
    });

    assert.equal(evaluateScheduleEnforcement(cache, startMs - 1).hardBlock, false);
    assert.equal(evaluateScheduleEnforcement(cache, startMs).hardBlock, true);
    assert.equal(evaluateScheduleEnforcement(cache, endMs - 1).hardBlock, true);
    assert.equal(evaluateScheduleEnforcement(cache, endMs).hardBlock, false);
});

test("schedule-enforcer handles midnight-crossing commitments and configured timezone formatting", () => {
    // 2026-12-23 23:00 MYT (15:00Z) to 2026-12-24 01:00 MYT (17:00Z)
    const startIso = "2026-12-23T15:00:00.000Z";
    const endIso = "2026-12-23T17:00:00.000Z";

    const klCache = buildScheduleCache({
        userId: "user-1",
        timezone: "Asia/Kuala_Lumpur",
        syncedAt: Date.parse("2026-12-23T14:00:00.000Z"),
        blocks: [{ event_id: "midnight-blk", start_time: startIso, end_time: endIso, slot_type: "Allocated" }]
    });

    // Before local midnight (23:30 MYT = 15:30Z) -> hard-blocked
    const beforeMidnight = evaluateScheduleEnforcement(klCache, Date.parse("2026-12-23T15:30:00.000Z"));
    assert.equal(beforeMidnight.hardBlock, true);
    assert.equal(beforeMidnight.commitment.timeRangeLabel, "11:00 PM – 1:00 AM (next day)");

    // After local midnight (00:30 MYT = 16:30Z) -> still hard-blocked
    const afterMidnight = evaluateScheduleEnforcement(klCache, Date.parse("2026-12-23T16:30:00.000Z"));
    assert.equal(afterMidnight.hardBlock, true);
    assert.equal(afterMidnight.commitment.endTimeLabel, "1:00 AM");

    // Same UTC interval in America/New_York (UTC-5 in Dec): 10:00 AM – 12:00 PM (same day!)
    assert.equal(
        formatCommitmentTimeRange(startIso, endIso, "America/New_York"),
        "10:00 AM – 12:00 PM"
    );
});

test("schedule-enforcer fails safe to micro-task mode when cache is missing, stale, invalid, or wrong user", () => {
    const now = Date.parse("2026-12-23T02:30:00.000Z");
    const block = {
        event_id: "blk-1",
        start_time: "2026-12-23T02:00:00.000Z",
        end_time: "2026-12-23T03:00:00.000Z",
        slot_type: "Allocated"
    };

    // Missing cache
    assert.equal(evaluateScheduleEnforcement(null, now).hardBlock, false);
    assert.equal(evaluateScheduleEnforcement(null, now).scheduleState, SCHEDULE_STATE.UNAVAILABLE);

    // Stale cache (> 7 days old)
    const staleCache = buildScheduleCache({
        userId: "user-1",
        timezone: "Asia/Kuala_Lumpur",
        syncedAt: now - SCHEDULE_ENFORCER_CONFIG.MAX_CACHE_AGE_MS - 1000,
        blocks: [block]
    });
    assert.equal(isScheduleCacheUsable(staleCache, now), false);
    assert.equal(evaluateScheduleEnforcement(staleCache, now).hardBlock, false);

    // Mismatched user
    const freshCache = buildScheduleCache({
        userId: "user-1",
        timezone: "Asia/Kuala_Lumpur",
        syncedAt: now - 1000,
        blocks: [block]
    });
    assert.equal(
        evaluateScheduleEnforcement(freshCache, now, { expectedUserId: "user-2" }).hardBlock,
        false
    );

    // Corrupted / invalid blocks ignored safely
    const corruptCache = { userId: "user-1", timezone: "Invalid/Zone", syncedAt: now - 1000, blocks: [{ slot_type: "Allocated", start_time: "bad" }] };
    assert.equal(evaluateScheduleEnforcement(corruptCache, now).hardBlock, false);
});

// ---------------------------------------------------------------------------
// 2. background.js + schedule-enforcer.js end-to-end integration tests
// ---------------------------------------------------------------------------

function createBackgroundHarness({ storageData = {}, startTime = Date.parse("2026-12-23T02:30:00.000Z"), fetchImpl = null } = {}) {
    let now = startTime;
    let uuidCounter = 0;
    const listeners = { installed: [], message: [], tabRemoved: [] };
    const sentToTabs = [];

    const storage = {
        async get(key) {
            return { [key]: storageData[key] === undefined ? undefined : structuredClone(storageData[key]) };
        },
        async set(obj) {
            for (const [k, v] of Object.entries(obj)) {
                storageData[k] = structuredClone(v);
            }
        }
    };

    const FakeDate = class extends Date {
        constructor(...args) {
            if (args.length === 0) super(now);
            else super(...args);
        }
        static now() { return now; }
    };

    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        Date: FakeDate,
        Promise,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Error,
        Map,
        Set,
        JSON,
        Intl,
        URL,
        encodeURIComponent,
        structuredClone,
        setTimeout,
        clearTimeout,
        fetch: fetchImpl || undefined,
        crypto: { randomUUID: () => `uuid_${++uuidCounter}` },
        chrome: {
            storage: { local: storage },
            runtime: {
                onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
                onMessage: { addListener: (fn) => listeners.message.push(fn) }
            },
            tabs: {
                onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
                sendMessage: async (tabId, msg) => {
                    sentToTabs.push({ tabId, msg });
                }
            }
        },
        importScripts(...files) {
            for (const file of files) {
                const code = fs.readFileSync(path.join(ROOT_DIR, file), "utf8");
                vm.runInContext(code, context, { filename: file });
            }
        }
    };

    const context = vm.createContext(sandbox);
    const bgCode = fs.readFileSync(path.join(ROOT_DIR, "background.js"), "utf8");
    vm.runInContext(bgCode, context, { filename: "background.js" });

    function sendTabMessage(message, tabId = 1) {
        return new Promise((resolve) => {
            let responded = false;
            const sendResponse = (res) => {
                responded = true;
                resolve(res);
            };
            for (const listener of listeners.message) {
                const keepOpen = listener(message, { tab: { id: tabId } }, sendResponse);
                if (keepOpen === true) return;
            }
            if (!responded) resolve(undefined);
        });
    }

    function sendDashboardMessage(message) {
        return new Promise((resolve) => {
            let responded = false;
            const sendResponse = (res) => {
                responded = true;
                resolve(res);
            };
            for (const listener of listeners.message) {
                const keepOpen = listener(message, { url: "http://localhost:5173/" }, sendResponse);
                if (keepOpen === true) return;
            }
            if (!responded) resolve(undefined);
        });
    }

    return {
        context,
        storageData,
        sentToTabs,
        setNow(ms) { now = ms; },
        advance(ms) { now += ms; },
        sendTabMessage,
        sendDashboardMessage
    };
}

test("background integration: schedule sync, hard-block enforcement, bypass prevention, live heartbeat transitions, telemetry, and offline cache", async () => {
    const userId = "22222222-2222-4222-8222-222222222222";
    const telemetryPosts = [];
    let isOffline = false;
    let currentTimezone = "Asia/Kuala_Lumpur";
    let currentBlocks = [
        {
            event_id: "alloc-class",
            start_time: "2026-12-23T02:00:00.000Z", // 10:00 MYT
            end_time: "2026-12-23T03:00:00.000Z",   // 11:00 MYT
            slot_type: "Allocated",
            buffer_applied: true
        },
        {
            event_id: "unalloc-study",
            start_time: "2026-12-23T03:00:00.000Z", // 11:00 MYT
            end_time: "2026-12-23T04:00:00.000Z",   // 12:00 PM MYT
            slot_type: "Unallocated",
            buffer_applied: false
        }
    ];

    const fakeFetch = async (url, options = {}) => {
        if (isOffline) {
            throw new Error("Network offline");
        }
        if (url.startsWith("http://localhost:4000/api/schedule")) {
            return {
                ok: true,
                status: 200,
                async json() {
                    return {
                        userId,
                        timezone: currentTimezone,
                        count: currentBlocks.length,
                        blocks: currentBlocks
                    };
                }
            };
        }
        if (url === "http://localhost:4000/api/telemetry/events") {
            telemetryPosts.push(JSON.parse(options.body));
            return { ok: true, status: 201, async json() { return { status: "recorded" }; } };
        }
        return { ok: true, status: 200, async json() { return { tasks: [], resolvedTasks: [] }; } };
    };

    const sw = createBackgroundHarness({
        storageData: {
            syncConfig: {
                backendUrl: "http://localhost:4000",
                userId,
                authToken: "mock-extension-jwt-token"
            }
        },
        startTime: Date.parse("2026-12-23T01:55:00.000Z"), // 09:55 MYT (5 min before commitment)
        fetchImpl: fakeFetch
    });

    // 1. Sync schedule from backend -> persisted locally in chrome.storage.local
    const syncRes = await sw.sendDashboardMessage({ type: "SYNC_SCHEDULE_NOW" });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.scheduleResult.status, "synced");
    assert.equal(syncRes.scheduleResult.blockCount, 2);
    assert.equal(sw.storageData.scheduleCache.timezone, "Asia/Kuala_Lumpur");

    // 2. Enter feed at 09:55 MYT (outside commitment) -> normal micro-task mode
    const beforeCommitment = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 10);
    assert.equal(beforeCommitment.hardBlock, false);
    assert.equal(beforeCommitment.enforcementMode, ENFORCEMENT_MODE.MICRO_TASK);

    // 3. Commitment starts at 10:00 MYT while user is already browsing -> heartbeat triggers hard-block!
    sw.setNow(Date.parse("2026-12-23T02:00:00.000Z"));
    const hbDuring = await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "YOUTUBE_SHORTS" }, 10);
    assert.equal(hbDuring.hardBlock, true);
    assert.equal(hbDuring.enforcementMode, ENFORCEMENT_MODE.HARD_BLOCK);
    assert.equal(hbDuring.commitment.timeRangeLabel, "10:00 AM – 11:00 AM");

    // 4. Attempting to bypass via TASK_DISMISSED during active hard-block is rejected!
    const bypassAttempt = await sw.sendTabMessage({
        type: "TASK_DISMISSED",
        sessionId: beforeCommitment.sessionId,
        taskId: beforeCommitment.task?.task_id
    }, 10);
    assert.equal(bypassAttempt.accepted, false);
    assert.equal(bypassAttempt.hardBlocked, true);

    // 5. Overlay confirms display -> records local event & posts hard_blocked telemetry once (deduplicated)
    await sw.sendTabMessage({
        type: "HARD_BLOCK_DISPLAYED",
        feedType: "YOUTUBE_SHORTS",
        commitment: hbDuring.commitment,
        displayed: true
    }, 10);
    await sw.sendTabMessage({
        type: "HARD_BLOCK_DISPLAYED",
        feedType: "YOUTUBE_SHORTS",
        commitment: hbDuring.commitment,
        displayed: true
    }, 10);
    assert.equal(telemetryPosts.length, 1);
    assert.equal(telemetryPosts[0].interactionStatus, "hard_blocked");
    assert.equal(telemetryPosts[0].targetUrl, "YOUTUBE_SHORTS");
    const loggedHardBlock = sw.storageData.eventLog.find((e) => e.type === "HARD_BLOCK_DISPLAYED");
    assert.equal(loggedHardBlock.interventionType, "hard_block");
    assert.equal(loggedHardBlock.displayed, true);
    assert.equal(loggedHardBlock.userId, userId);

    // 6. Offline resilience: backend goes offline -> failed sync preserves cached schedule and still hard-blocks!
    isOffline = true;
    const offlineSync = await sw.sendDashboardMessage({ type: "SYNC_SCHEDULE_NOW" });
    assert.equal(offlineSync.scheduleResult.status, "offline");
    assert.equal(offlineSync.scheduleResult.preservedCache, true);
    const offlineEnter = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 11);
    assert.equal(offlineEnter.hardBlock, true);
    assert.equal(offlineEnter.commitment.timeRangeLabel, "10:00 AM – 11:00 AM");

    // 7. Commitment ends at 11:00 MYT (Unallocated learning window) -> heartbeat lifts hard-block!
    sw.setNow(Date.parse("2026-12-23T03:00:00.000Z"));
    const hbAfter = await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "YOUTUBE_SHORTS" }, 10);
    assert.equal(hbAfter.hardBlock, false);
    assert.equal(hbAfter.scheduleState, SCHEDULE_STATE.UNALLOCATED);

    // Content script re-announces feed entry when hard-block lifts to resume normal micro-task flow.
    const afterLiftEnter = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 10);
    assert.equal(afterLiftEnter.hardBlock, false);
    assert.equal(afterLiftEnter.enforcementMode, ENFORCEMENT_MODE.MICRO_TASK);

    // 8. Live schedule + timezone update while extension is running broadcasts SCHEDULE_ENFORCEMENT_UPDATED
    isOffline = false;
    currentTimezone = "UTC";
    currentBlocks = [
        {
            event_id: "alloc-new-utc",
            start_time: "2026-12-23T02:30:00.000Z",
            end_time: "2026-12-23T04:00:00.000Z",
            slot_type: "Allocated",
            buffer_applied: true
        }
    ];
    sw.sentToTabs.length = 0;
    await sw.sendDashboardMessage({ type: "SYNC_SCHEDULE_NOW" });
    const broadcast = sw.sentToTabs.find((t) => t.tabId === 10 && t.msg.type === "SCHEDULE_ENFORCEMENT_UPDATED");
    assert.ok(broadcast);
    assert.equal(broadcast.msg.hardBlock, true);
    assert.equal(broadcast.msg.timezone, "UTC");
    assert.equal(broadcast.msg.commitment.timeRangeLabel, "2:30 AM – 4:00 AM");
});
