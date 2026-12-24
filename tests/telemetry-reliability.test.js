// CRIT-02 Reliability tests for Chrome extension background.js and VS Code companion.
// Run with: node --test tests/telemetry-reliability.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const crypto = require("node:crypto");

const ROOT_DIR = path.resolve(__dirname, "..");
const BG_PATH = path.join(ROOT_DIR, "background.js");
const VS_EXT_PATH = path.join(ROOT_DIR, "vscode-extension", "extension.js");
const os = require("node:os");
const { createQueueStore } = require("../vscode-extension/queue-store.js");
const { createT3ActivityTracker } = require("../vscode-extension/tracker.js");

function createFakeIndexedDB() {
    const stores = new Map();
    function ensureStore(name) {
        if (!stores.has(name)) {
            stores.set(name, new Map());
        }
        return stores.get(name);
    }
    return {
        open() {
            const req = {};
            queueMicrotask(() => {
                const db = {
                    objectStoreNames: { contains: (n) => stores.has(n) },
                    createObjectStore: (n) => {
                        ensureStore(n);
                        return { createIndex() {} };
                    },
                    transaction: (name) => {
                        const map = ensureStore(Array.isArray(name) ? name[0] : name);
                        const tx = {
                            oncomplete: null,
                            onerror: null,
                            onabort: null,
                            objectStore: () => ({
                                index: (field) => ({
                                    getAll: (value) => {
                                        const r = {};
                                        queueMicrotask(() => {
                                            r.result = Array.from(map.values()).filter((row) => row[field] === value);
                                            r.onsuccess?.();
                                            tx.oncomplete?.();
                                        });
                                        return r;
                                    }
                                }),
                                getAll: () => {
                                    const r = {};
                                    queueMicrotask(() => {
                                        r.result = Array.from(map.values());
                                        r.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return r;
                                },
                                get: (key) => {
                                    const r = {};
                                    queueMicrotask(() => {
                                        r.result = map.get(key) ?? undefined;
                                        r.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return r;
                                },
                                put: (val) => {
                                    const r = {};
                                    queueMicrotask(() => {
                                        map.set(val.task_id, structuredClone(val));
                                        r.result = val.task_id;
                                        r.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return r;
                                },
                                add: (val) => {
                                    const r = {};
                                    queueMicrotask(() => {
                                        map.set(val.task_id, structuredClone(val));
                                        r.result = val.task_id;
                                        r.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return r;
                                },
                                delete: (key) => {
                                    const r = {};
                                    queueMicrotask(() => {
                                        map.delete(key);
                                        r.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return r;
                                },
                                clear: () => {
                                    const r = {};
                                    queueMicrotask(() => {
                                        map.clear();
                                        r.onsuccess?.();
                                        tx.oncomplete?.();
                                    });
                                    return r;
                                }
                            })
                        };
                        return tx;
                    }
                };
                req.result = db;
                req.onupgradeneeded?.({ target: { result: db } });
                req.onsuccess?.({ target: { result: db } });
            });
            return req;
        }
    };
}

function createChromeBackgroundHarness({ storageData = {}, fetchImpl } = {}) {
    const messageListeners = [];
    const externalListeners = [];
    const alarms = {};
    const alarmListeners = [];
    const store = storageData;
    const badge = { text: "" };
    const context = {
        console: { log() {}, warn() {}, error() {} },
        crypto,
        URL,
        URLSearchParams,
        AbortController,
        setTimeout,
        clearTimeout,
        Date,
        Promise,
        Map,
        Set,
        JSON,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Error,
        RegExp,
        encodeURIComponent,
        structuredClone,
        atob,
        indexedDB: createFakeIndexedDB(),
        fetch: fetchImpl,
        importScripts(...files) {
            for (const f of files) {
                const full = path.join(ROOT_DIR, f);
                vm.runInContext(fs.readFileSync(full, "utf8"), context, { filename: full });
            }
        },
        chrome: {
            storage: {
                local: {
                    async get(keys) {
                        if (typeof keys === "string") {
                            return { [keys]: store[keys] };
                        }
                        if (Array.isArray(keys)) {
                            const out = {};
                            for (const k of keys) out[k] = store[k];
                            return out;
                        }
                        return { ...store };
                    },
                    async set(obj) {
                        Object.assign(store, structuredClone(obj));
                    }
                }
            },
            runtime: {
                onInstalled: { addListener() {} },
                onStartup: { addListener() {} },
                onMessage: { addListener: (fn) => messageListeners.push(fn) },
                onMessageExternal: { addListener: (fn) => externalListeners.push(fn) }
            },
            tabs: {
                onRemoved: { addListener() {} },
                query: async () => [],
                sendMessage: async () => {}
            },
            action: {
                setBadgeText: ({ text }) => { badge.text = text; },
                onClicked: { addListener() {} }
            },
            alarms: {
                create: (name, info) => { alarms[name] = info; },
                onAlarm: { addListener: (fn) => alarmListeners.push(fn) }
            }
        }
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(BG_PATH, "utf8"), context, { filename: BG_PATH });

    function sendDashboardMessage(msg) {
        return new Promise((resolve) => {
            const sender = { url: "http://localhost:5173/" };
            for (const listener of messageListeners) {
                const handled = listener(msg, sender, resolve);
                if (handled) return;
            }
            resolve(null);
        });
    }

    function sendTabMessage(msg, tabId = 1) {
        return new Promise((resolve) => {
            for (const listener of messageListeners) {
                const handled = listener(msg, { tab: { id: tabId }, url: "https://www.youtube.com/shorts/a" }, resolve);
                if (handled) return;
            }
            resolve(null);
        });
    }

    const fireAlarm = (name) => alarmListeners.forEach((fn) => fn({ name }));

    return { context, badge, storageData: store, alarms, fireAlarm, sendDashboardMessage, sendTabMessage };
}

test("Chrome extension: concurrent flushPendingActions calls coalesce without duplicate POSTs", async () => {
    const posts = [];
    const fakeFetch = async (url, options = {}) => {
        if (url.endsWith("/api/telemetry/sessions")) {
            await new Promise((r) => setTimeout(r, 25));
            posts.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) });
            return { ok: true, status: 201, json: async () => ({ status: "recorded", duplicate: false }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
    };

    const sw = createChromeBackgroundHarness({
        storageData: {
            syncConfig: {
                backendUrl: "http://localhost:4000",
                userId: "user-A",
                authToken: "token-A"
            },
            pendingSyncActions: [
                {
                    actionId: "t1:unique-001",
                    clientSessionId: "t1:unique-001",
                    type: "TELEMETRY_SESSION",
                    userId: "user-A",
                    startTimestamp: "2026-12-24T01:00:00.000Z",
                    endTimestamp: "2026-12-24T01:02:00.000Z",
                    t1DistractionMin: 2,
                    t2EducationalMin: 0,
                    t3WorkspaceMin: 0,
                    wlrFlag: false,
                    attempts: 0,
                    nextRetryAt: 0,
                    status: "pending_sync"
                }
            ]
        },
        fetchImpl: fakeFetch
    });

    const [r1, r2, r3] = await Promise.all([
        sw.context.flushPendingActions({ force: true }),
        sw.context.flushPendingActions({ force: true }),
        sw.context.flushPendingActions({ force: true })
    ]);

    assert.equal(posts.length, 1, "must send exactly 1 POST under concurrent flush triggers");
    assert.equal(posts[0].body.clientSessionId, "t1:unique-001");
    assert.equal(r1.flushed, 1);
    assert.equal(r2.flushed, 1);
    assert.equal(r3.flushed, 1);
    assert.equal(sw.storageData.pendingSyncActions.length, 0);
});

test("Chrome extension: quarantines malformed 400 items without blocking valid items and pauses on 401", async () => {
    const sentIds = [];
    const fakeFetch = async (url, options = {}) => {
        const body = JSON.parse(options.body);
        sentIds.push(body.clientSessionId);
        if (body.clientSessionId === "bad-item") {
            return { ok: false, status: 400, json: async () => ({ error: { message: "Invalid" } }) };
        }
        return { ok: true, status: 201, json: async () => ({ status: "recorded" }) };
    };

    const sw = createChromeBackgroundHarness({
        storageData: {
            syncConfig: { backendUrl: "http://localhost:4000", userId: "user-A", authToken: "token-A" },
            pendingSyncActions: [
                {
                    actionId: "bad-item",
                    clientSessionId: "bad-item",
                    type: "TELEMETRY_SESSION",
                    userId: "user-A",
                    startTimestamp: "invalid",
                    t1DistractionMin: 1,
                    attempts: 0,
                    nextRetryAt: 0,
                    status: "pending_sync"
                },
                {
                    actionId: "good-item",
                    clientSessionId: "good-item",
                    type: "TELEMETRY_SESSION",
                    userId: "user-A",
                    startTimestamp: "2026-12-24T01:00:00.000Z",
                    endTimestamp: "2026-12-24T01:01:00.000Z",
                    t1DistractionMin: 1,
                    attempts: 0,
                    nextRetryAt: 0,
                    status: "pending_sync"
                }
            ]
        },
        fetchImpl: fakeFetch
    });

    const res = await sw.context.flushPendingActions({ force: true });
    assert.equal(res.flushed, 1);
    assert.equal(res.quarantined, 1);
    assert.equal(res.remaining, 0);
    assert.equal(sw.storageData.quarantinedSyncActions.length, 1);
    assert.equal(sw.storageData.quarantinedSyncActions[0].actionId, "bad-item");

    // 401 pauses and keeps the item safe (never deletes!)
    sw.storageData.pendingSyncActions = [
        {
            actionId: "auth-item",
            clientSessionId: "auth-item",
            type: "TELEMETRY_SESSION",
            userId: "user-A",
            startTimestamp: "2026-12-24T02:00:00.000Z",
            endTimestamp: "2026-12-24T02:01:00.000Z",
            t1DistractionMin: 1,
            attempts: 0,
            nextRetryAt: 0,
            status: "pending_sync"
        }
    ];
    sw.context.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const authRes = await sw.context.flushPendingActions({ force: true });
    assert.equal(authRes.status, "auth_required");
    assert.equal(sw.storageData.pendingSyncActions.length, 1);
    assert.equal(sw.storageData.pendingSyncActions[0].status, "auth_required");
});

test("Chrome extension: isolates queued telemetry across account switch A -> B -> A without cross-account upload", async () => {
    const uploads = [];
    const fakeFetch = async (url, options = {}) => {
        if (url.endsWith("/api/telemetry/sessions")) {
            uploads.push({ auth: options.headers.Authorization, body: JSON.parse(options.body) });
            return { ok: true, status: 201, json: async () => ({ status: "recorded" }) };
        }
        return { ok: true, status: 200, json: async () => ({ tasks: [], blocks: [] }) };
    };

    const sw = createChromeBackgroundHarness({
        storageData: {
            syncConfig: { backendUrl: "http://localhost:4000", userId: "user-A", authToken: "token-A" },
            pendingSyncActions: [
                {
                    actionId: "a-session-1",
                    clientSessionId: "a-session-1",
                    type: "TELEMETRY_SESSION",
                    userId: "user-A",
                    startTimestamp: "2026-12-24T01:00:00.000Z",
                    endTimestamp: "2026-12-24T01:03:00.000Z",
                    t1DistractionMin: 3,
                    attempts: 0,
                    nextRetryAt: 0,
                    status: "pending_sync"
                }
            ]
        },
        fetchImpl: fakeFetch
    });

    // Switch to Account B -> Account A's pending item MUST NOT be uploaded with token-B!
    await sw.sendDashboardMessage({
        type: "CONFIGURE_SYNC",
        backendUrl: "http://localhost:4000",
        userId: "user-B",
        authToken: "token-B"
    });
    assert.equal(uploads.length, 0, "Account A's telemetry must NEVER upload under Account B's token");
    assert.equal(sw.storageData.pendingSyncActionsByUser["user-A"].length, 1);

    // Switch back to Account A -> Account A's item restores and uploads under token-A!
    await sw.sendDashboardMessage({
        type: "CONFIGURE_SYNC",
        backendUrl: "http://localhost:4000",
        userId: "user-A",
        authToken: "token-A-fresh"
    });
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].auth, "Bearer token-A-fresh");
    assert.equal(uploads[0].body.clientSessionId, "a-session-1");
});

test("Chrome extension: persists hard_blocked deduplication across MV3 service worker restarts", async () => {
    let posts = 0;
    const sharedStorage = {
        syncConfig: { backendUrl: "http://localhost:4000", userId: "user-A", authToken: "token-A" }
    };
    const fakeFetch = async (url) => {
        if (url.endsWith("/api/telemetry/events")) {
            posts += 1;
            return { ok: true, status: 201, json: async () => ({ status: "recorded" }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
    };

    const commitment = {
        eventId: "block-1",
        startTime: "2026-12-24T01:00:00.000Z",
        endTime: new Date(Date.now() + 60 * 60 * 1000).toISOString()
    };

    const sw1 = createChromeBackgroundHarness({ storageData: sharedStorage, fetchImpl: fakeFetch });
    await sw1.context.recordHardBlockTelemetry({ feedType: "YOUTUBE_SHORTS", commitment });
    assert.equal(posts, 1);

    // Simulate MV3 SW restart with empty in-memory Set but persisted chrome.storage.local
    const sw2 = createChromeBackgroundHarness({ storageData: sharedStorage, fetchImpl: fakeFetch });
    const res2 = await sw2.context.recordHardBlockTelemetry({ feedType: "YOUTUBE_SHORTS", commitment });
    assert.equal(res2.deduplicated, true);
    assert.equal(posts, 1);
});

test("VS Code tracker: clamps endTimestamp to last active tick across OS sleep and survives backward clock jump", () => {
    const tracker = createT3ActivityTracker({
        idleThresholdMs: 2 * 60 * 1000,
        minFlushMs: 6 * 1000,
        initialFocused: true
    });
    const base = Date.parse("2026-12-24T01:00:00.000Z");
    tracker.onActivity(base);
    tracker.tick(base + 60 * 1000);
    // Simulate backward clock jump of 30s -> must not stall
    tracker.tick(base + 30 * 1000);
    tracker.tick(base + 90 * 1000);
    // Simulate 4-hour OS sleep -> only idle deadline (base + 2m) is counted, endTimestamp must NOT be base + 4h!
    const session = tracker.drainSession(base + 4 * 60 * 60 * 1000);
    assert.equal(session.t3WorkspaceMin, 2);
    assert.equal(session.endTimestamp, new Date(base + 2 * 60 * 1000).toISOString());
    assert.ok(session.clientSessionId.startsWith("t3:"));
});

function loadVsCodeWithMocks({ stateData = {}, secretsData = {}, fetchImpl, storageDir }) {
    const commands = new Map();
    const state = new Map(Object.entries(stateData));
    const secrets = new Map(Object.entries(secretsData));
    const mockVscode = {
        StatusBarAlignment: { Right: 2 },
        workspace: {
            getConfiguration: () => ({
                get: (k) => (k === "backendUrl" ? "http://localhost:4000" : "")
            }),
            onDidChangeTextDocument: () => ({ dispose() {} }),
            onDidSaveTextDocument: () => ({ dispose() {} })
        },
        window: {
            state: { focused: true },
            createStatusBarItem: () => ({ text: "", tooltip: "", command: "", show() {}, dispose() {} }),
            onDidChangeActiveTextEditor: () => ({ dispose() {} }),
            onDidChangeTextEditorSelection: () => ({ dispose() {} }),
            onDidChangeWindowState: () => ({ dispose() {} }),
            showQuickPick: async () => null,
            showInputBox: async () => null,
            showInformationMessage() {},
            showWarningMessage() {},
            showErrorMessage() {},
            registerUriHandler: () => ({ dispose() {} })
        },
        commands: {
            registerCommand: (id, fn) => {
                commands.set(id, fn);
                return { dispose() {} };
            }
        }
    };

    const origLoad = Module._load;
    const origFetch = global.fetch;
    global.fetch = fetchImpl;
    delete require.cache[VS_EXT_PATH];
    Module._load = function (req, parent, isMain) {
        if (req === "vscode") return mockVscode;
        return origLoad.call(this, req, parent, isMain);
    };

    const ext = require(VS_EXT_PATH);
    const subscriptions = [];
    const context = {
        subscriptions,
        globalStorageUri: { fsPath: storageDir },
        secrets: {
            get: async (k) => secrets.get(k),
            store: async (k, v) => secrets.set(k, v),
            delete: async (k) => secrets.delete(k)
        },
        globalState: {
            get: (k, fallback) => (state.has(k) ? state.get(k) : fallback),
            update: async (k, v) => state.set(k, v)
        }
    };

    const cleanup = () => {
        for (const sub of subscriptions) sub?.dispose?.();
        Module._load = origLoad;
        global.fetch = origFetch;
        delete require.cache[VS_EXT_PATH];
    };

    return { ext, context, commands, state, secrets, cleanup };
}

test("VS Code companion: persists queued T3 per account across offline failure, restart, and disconnect", async () => {
    const uploads = [];
    let backendUp = false;
    const fetchMock = async (url, options = {}) => {
        if (url.endsWith("/api/telemetry/sessions")) {
            if (!backendUp) {
                throw new Error("ECONNREFUSED");
            }
            uploads.push({ auth: options.headers.Authorization, body: JSON.parse(options.body) });
            return { ok: true, status: 201, json: async () => ({ status: "recorded" }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: "revoked" }) };
    };

    const sharedState = {
        "scrollshift.userId": "user-A",
        "scrollshift.pendingT3SessionsByUser": {
            "user-A": [
                {
                    clientSessionId: "t3:offline-1",
                    userId: "user-A",
                    startTimestamp: "2026-12-24T01:00:00.000Z",
                    endTimestamp: "2026-12-24T01:05:00.000Z",
                    t1DistractionMin: 0,
                    t2EducationalMin: 0,
                    t3WorkspaceMin: 5,
                    wlrFlag: true,
                    attempts: 0,
                    nextRetryAt: 0,
                    status: "pending_sync"
                }
            ]
        }
    };

    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrollshift-queue-"));
    const queue = createQueueStore(path.join(storageDir, "t3-queue"));
    const pendingA = () => queue.list("pending", "user-A");

    // 1. Offline flush keeps item in user-A's bucket and increments attempts
    const s1 = loadVsCodeWithMocks({
        stateData: sharedState,
        secretsData: { "scrollshift.authToken": "token-A" },
        storageDir,
        fetchImpl: fetchMock
    });
    try {
        const api = await s1.ext.activate(s1.context);
        await api.flushNow();
        const afterFail = pendingA();
        assert.equal(afterFail.length, 1);
        assert.equal(afterFail[0].attempts, 1);

        // 2. Disconnect while offline MUST preserve user-A's pending T3 session!
        await s1.commands.get("scrollshift.disconnectAccount")();
        assert.equal(pendingA().length, 1);
        assert.equal(s1.secrets.get("scrollshift.authToken"), undefined);

        // 3. Reconnect as Account B while backend is UP -> MUST NOT upload Account A's session!
        backendUp = true;
        const s2 = loadVsCodeWithMocks({
            stateData: Object.fromEntries(s1.state.entries()),
            secretsData: { "scrollshift.authToken": "token-B" },
            storageDir,
            fetchImpl: fetchMock
        });
        try {
            s2.state.set("scrollshift.userId", "user-B");
            const apiB = await s2.ext.activate(s2.context);
            await apiB.flushNow();
            assert.equal(uploads.length, 0, "Account A's T3 session must never upload with Account B's token");

            // 4. Restart/reconnect as Account A -> uploads exact same clientSessionId once!
            s2.state.set("scrollshift.userId", "user-A");
            s2.secrets.set("scrollshift.authToken", "token-A-new");
            const s3 = loadVsCodeWithMocks({
                stateData: Object.fromEntries(s2.state.entries()),
                secretsData: { "scrollshift.authToken": "token-A-new" },
                storageDir,
                fetchImpl: fetchMock
            });
            try {
                const apiA = await s3.ext.activate(s3.context);
                await Promise.all([apiA.flushNow(), apiA.flushNow()]);
                assert.equal(uploads.length, 1);
                assert.equal(uploads[0].auth, "Bearer token-A-new");
                assert.equal(uploads[0].body.clientSessionId, "t3:offline-1");
                assert.equal(pendingA().length, 0);
            } finally {
                s3.cleanup();
            }
        } finally {
            s2.cleanup();
        }
    } finally {
        s1.cleanup();
    }
});

// ---- Retry reliability: transient failures are never a reason to give up on telemetry ----

const OUTAGE_FAILURES = [
    () => { throw new Error("ECONNREFUSED"); },
    () => { throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" }); },
    () => ({ ok: false, status: 500, json: async () => ({}) }),
    () => ({ ok: false, status: 503, json: async () => ({}) }),
    () => ({ ok: false, status: 429, json: async () => ({}) }),
    // A bare 404 from a proxy or half-deployed host does not mean the data is bad.
    () => ({ ok: false, status: 404, json: async () => ({ error: { code: "NOT_FOUND" } }) })
];

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const at = "2026-12-24T01:00:00.000Z";
const action = (actionId, type, extra = {}) => ({
    actionId,
    type,
    userId: "user-A",
    attempts: 0,
    nextRetryAt: 0,
    status: "pending_sync",
    ...extra
});
const everyActionType = () => [
    action("session", "TELEMETRY_SESSION", { clientSessionId: "session", startTimestamp: at, t1DistractionMin: 1 }),
    action("done", "TASK_COMPLETED", { clientEventId: "done", taskId: TASK_ID, timestamp: 1 }),
    action("block", "HARD_BLOCK_TELEMETRY", { clientEventId: "block", timestamp: 1 }),
    action("post", "POST_TASK_ACTION", { taskId: TASK_ID, action: "return_to_feed" }),
    action("reflect", "REFLECTION_EVENT", { reflectionId: "r1", triggeredAt: at }),
    action("launch", "WORKSPACE_LAUNCH_EVENT", { launchId: "l1", launchOutcome: "launched", initiatedAt: at })
];
const signedIn = (userId, token) => ({ backendUrl: "http://localhost:4000", userId, authToken: token });
const ok = () => ({ ok: true, status: 201, json: async () => ({}) });

test("Chrome retry: a long outage quarantines nothing, survives a restart, and recovers exactly once", async () => {
    let calls = 0;
    const storageData = { syncConfig: signedIn("user-A", "token-A"), pendingSyncActions: everyActionType() };
    const first = createChromeBackgroundHarness({
        storageData,
        fetchImpl: async () => OUTAGE_FAILURES[calls++ % OUTAGE_FAILURES.length]()
    });
    for (let pass = 0; pass < 60; pass += 1) {
        const before = calls;
        await first.context.flushPendingActions({ force: true });
        assert.ok(calls - before <= 3, "a pass stops after three failures in a row");
    }
    assert.equal(first.storageData.pendingSyncActions.length, 6);
    assert.equal((first.storageData.quarantinedSyncActions || []).length, 0);
    for (const item of first.storageData.pendingSyncActions) {
        assert.ok(item.attempts > 8, `${item.actionId} is retried past the old limit`);
        assert.ok(item.nextRetryAt - Date.now() <= 5 * 60 * 1000, "backoff is capped at 5 minutes");
    }

    // Service worker restart with the same storage, then the server comes back.
    const uploads = [];
    const second = createChromeBackgroundHarness({
        storageData: first.storageData,
        fetchImpl: async (url, options = {}) => {
            uploads.push(`${url} ${options.body}`);
            return ok();
        }
    });
    await second.context.flushPendingActions({ force: true });
    await second.context.flushPendingActions({ force: true });
    assert.equal(uploads.length, 6);
    assert.equal(new Set(uploads).size, 6);
    assert.equal(second.storageData.pendingSyncActions.length, 0);
});

test("Chrome retry: only a definitive rejection quarantines", async () => {
    const sw = createChromeBackgroundHarness({
        storageData: {
            syncConfig: signedIn("user-A", "token-A"),
            pendingSyncActions: [everyActionType()[3]]
        },
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: { code: "TASK_NOT_FOUND" } }) })
    });
    const result = await sw.context.flushPendingActions({ force: true });
    assert.equal(result.quarantined, 1);
    assert.equal(sw.storageData.quarantinedSyncActions[0].reason, "permanent_invalid");
});

test("Chrome retry: items that keep failing do not starve the others", async () => {
    const poison = [1, 2, 3, 4].map((n) =>
        action(`bad-${n}`, "TELEMETRY_SESSION", { clientSessionId: `bad-${n}`, startTimestamp: at })
    );
    const good = action("good", "TELEMETRY_SESSION", { clientSessionId: "good", startTimestamp: at });
    const sent = [];
    const sw = createChromeBackgroundHarness({
        storageData: { syncConfig: signedIn("user-A", "token-A"), pendingSyncActions: [...poison, good] },
        fetchImpl: async (url, options) => {
            const id = JSON.parse(options.body).clientSessionId;
            if (id !== "good") return { ok: false, status: 500, json: async () => ({}) };
            sent.push(id);
            return ok();
        }
    });
    await sw.context.flushPendingActions({ force: true });
    await sw.context.flushPendingActions({ force: true });
    assert.deepEqual(sent, ["good"]);
    assert.equal(sw.storageData.pendingSyncActions.length, 4);
});

test("Chrome retry: switching account mid-outage never sends A's items as B", async () => {
    let online = false;
    const uploads = [];
    const sw = createChromeBackgroundHarness({
        storageData: { syncConfig: signedIn("user-A", "token-A"), pendingSyncActions: everyActionType() },
        fetchImpl: async (url, options = {}) => {
            const isUpload = /\/api\/(telemetry|tasks\/[^/]+\/post-task)/.test(url) && options.method === "POST";
            if (!online) throw new Error("ECONNREFUSED");
            if (isUpload) uploads.push(options.headers.Authorization);
            return { ok: true, status: 200, json: async () => ({ tasks: [], blocks: [] }) };
        }
    });
    const connect = (userId, authToken) =>
        sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", ...signedIn(userId, authToken) });

    for (let pass = 0; pass < 12; pass += 1) await sw.context.flushPendingActions({ force: true });
    await connect("user-B", "token-B");
    online = true;
    await sw.context.flushPendingActions({ force: true });
    assert.deepEqual(uploads, []);
    assert.equal(sw.storageData.pendingSyncActionsByUser["user-A"].length, 6);

    await connect("user-A", "token-A2");
    await sw.context.flushPendingActions({ force: true });
    assert.equal(uploads.length, 6);
    assert.ok(uploads.every((auth) => auth === "Bearer token-A2"));
});

test("Chrome retry: ownerless items stay quarantined and quarantine is never trimmed", async () => {
    const old = Array.from({ length: 300 }, (_, n) => ({ actionId: `q-${n}`, reason: "earlier" }));
    const sent = [];
    const sw = createChromeBackgroundHarness({
        storageData: {
            syncConfig: signedIn("user-A", "token-A"),
            quarantinedSyncActions: old,
            pendingSyncActions: [{ actionId: "no-owner", type: "TELEMETRY_SESSION", startTimestamp: at }]
        },
        fetchImpl: async (url) => {
            sent.push(url);
            return ok();
        }
    });
    await sw.context.flushPendingActions({ force: true });
    await sw.context.flushPendingActions({ force: true });
    assert.deepEqual(sent, []);
    assert.equal(sw.storageData.quarantinedSyncActions.length, 301);
    assert.equal(sw.storageData.quarantinedSyncActions.at(-1).reason, "missing_user_id");
});

test("HIGH-19: losing focus sends the measured T1 at once and nothing for the unfocused time", async () => {
    const sessions = [];
    const sw = createChromeBackgroundHarness({
        storageData: { syncConfig: signedIn("user-A", "token-A") },
        fetchImpl: async (url, options = {}) => {
            if (url.endsWith("/api/telemetry/sessions")) sessions.push(JSON.parse(options.body));
            return ok();
        }
    });
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    sw.context.Date = class extends Date {
        constructor(...args) {
            super(...(args.length ? args : [now]));
        }
        static now() {
            return now;
        }
    };
    const feed = (type, extra = {}) =>
        sw.sendTabMessage({ type, feedType: "YOUTUBE_SHORTS", focused: true, overlayOpen: false, ...extra });
    const after = (seconds) => {
        now += seconds * 1000;
    };

    const entry = await feed("FEED_ENTERED");
    await feed("TASK_BYPASSED", { sessionId: entry.sessionId, taskId: entry.task?.task_id || null });
    after(30);
    await feed("FEED_HEARTBEAT");
    after(15);
    await feed("FEED_ATTENTION", { focused: false });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].t1DistractionMin, 0.75);
    assert.equal(sessions[0].endTimestamp, "2026-01-01T00:00:45.000Z");

    after(30);
    await feed("FEED_HEARTBEAT", { focused: false });
    after(30);
    await feed("FEED_ATTENTION", { focused: true });
    after(30);
    await feed("FEED_EXITED");
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].t1DistractionMin, 0.5);
    assert.equal(sessions[1].startTimestamp, "2026-01-01T00:01:45.000Z");
});

// ---- HIGH-18 (timeouts, session lock) and HIGH-15 (empty task cache) ----
const SLOW_TASK_ID = "11111111-2222-4333-8444-555555555555";
const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const pause = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const backendTask = () => ({
    task_id: SLOW_TASK_ID,
    user_id: "user-A",
    prompt: "What keyword declares a constant?",
    task_type: "concept_recall",
    target_domain: "JavaScript"
});

// Timers of one second or more are held until the test fires them.
function holdTimers(sw) {
    const held = [];
    sw.context.setTimeout = (fn, ms) => {
        if (ms < 1000) return setTimeout(fn, ms);
        const timer = { fn, ms, cancelled: false };
        held.push(timer);
        return timer;
    };
    sw.context.clearTimeout = (timer) => {
        if (timer && typeof timer === "object" && "cancelled" in timer) timer.cancelled = true;
        else clearTimeout(timer);
    };
    return {
        pending: () => held.filter((t) => !t.cancelled).map((t) => t.ms),
        async fire(ms) {
            const timer = held.find((t) => !t.cancelled && t.ms === ms);
            assert.ok(timer, `no pending ${ms} ms timer`);
            timer.cancelled = true;
            timer.fn();
            await pause();
        }
    };
}

// A request that only ends when its signal aborts.
const hang = (signal) =>
    new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
    });

function connected(respond) {
    const calls = [];
    const sw = createChromeBackgroundHarness({
        storageData: { syncConfig: signedIn("user-A", "token-A") },
        fetchImpl: async (url, options = {}) => {
            const route = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
            calls.push({ route, options, body: options.body ? JSON.parse(options.body) : null });
            const custom = respond?.(route, options);
            if (custom) return custom;
            if (route === "/api/schedule") return json({ blocks: [] });
            if (route === "/api/tasks/sync") return json({ tasks: [backendTask()], availableTaskIds: [SLOW_TASK_ID] });
            return json({});
        }
    });
    const timers = holdTimers(sw);
    const count = (route) => calls.filter((c) => c.route === route).length;
    return { sw, calls, timers, count };
}

const EVALUATE = `/api/tasks/${SLOW_TASK_ID}/evaluate`;

async function enterFeed(sw) {
    const entry = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" });
    assert.equal(entry.task?.task_id, SLOW_TASK_ID);
    return entry;
}

const submit = (sw, entry, submittedAnswer = "const") =>
    sw.sendTabMessage({ type: "SUBMIT_TASK_ANSWER", sessionId: entry.sessionId, taskId: SLOW_TASK_ID, submittedAnswer });

test("HIGH-18: schedule sync, task sync and answer checks all give up after their limit", async () => {
    let stall = null;
    const { sw, timers } = connected((route, options) => {
        if (route === stall) return hang(options.signal);
        // Headers arrive but the body never does: the limit must cover that too.
        if (route === "/api/schedule" && stall === "body") {
            return { ok: true, status: 200, json: () => hang(options.signal) };
        }
        return null;
    });
    const entry = await enterFeed(sw);

    for (stall of ["/api/schedule", "body"]) {
        const pending = sw.sendDashboardMessage({ type: "SYNC_SCHEDULE_NOW" });
        await pause();
        await timers.fire(8000);
        assert.equal((await pending).scheduleResult.status, "offline");
    }

    stall = "/api/tasks/sync";
    const syncing = sw.context.prefetchTasksFromBackend();
    await pause();
    await timers.fire(8000);
    assert.equal((await syncing).status, "offline");

    stall = EVALUATE;
    const checking = submit(sw, entry);
    await pause();
    await timers.fire(25000);
    assert.equal((await checking).outcome, "uncertain");
});

test("HIGH-18: a slow answer check does not block the session, is sent once, and outranks a dismissal", async () => {
    let answer;
    const { sw, count } = connected((route) =>
        route === EVALUATE ? new Promise((resolve) => (answer = resolve)) : null
    );
    const entry = await enterFeed(sw);

    const first = submit(sw, entry);
    await pause();
    const second = submit(sw, entry);
    const different = await submit(sw, entry, "let");
    assert.match(different.feedback, /Still checking/);

    const beat = await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "YOUTUBE_SHORTS" });
    assert.equal(beat.registered, true, "other session messages are handled while the answer is in flight");

    const dismissal = sw.sendTabMessage({ type: "TASK_DISMISSED", sessionId: entry.sessionId, taskId: SLOW_TASK_ID });
    await pause();
    answer(json({ isCorrect: true, shapingWeek: 1 }));

    assert.equal((await first).outcome, "correct");
    assert.equal((await second).outcome, "correct");
    assert.equal((await dismissal).accepted, false);
    assert.equal(count(EVALUATE), 1);
});

test("HIGH-18: a retry after a lost reply completes the task once, timed to the first attempt", async () => {
    let evaluations = 0;
    const { sw, calls, timers } = connected((route, options) => {
        if (route !== EVALUATE) return null;
        evaluations += 1;
        return evaluations === 1
            ? hang(options.signal)
            : json({ error: { code: "TASK_ALREADY_COMPLETED", message: "done" } }, 409);
    });
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    sw.context.Date = class extends Date {
        constructor(...args) {
            super(...(args.length ? args : [now]));
        }
        static now() {
            return now;
        }
    };
    const entry = await enterFeed(sw);

    now += 30_000;
    const lost = submit(sw, entry);
    await pause();
    await timers.fire(25000);
    assert.equal((await lost).outcome, "uncertain");

    now += 60_000;
    assert.equal((await submit(sw, entry)).outcome, "correct");
    const practice = calls.filter((c) => c.route === "/api/telemetry/sessions" && c.body.t2EducationalMin > 0);
    assert.equal(practice.length, 1);
    assert.equal(practice[0].body.t2EducationalMin, 0.5);
    assert.equal(practice[0].body.endTimestamp, "2026-01-01T00:00:30.000Z");
    assert.equal(sw.storageData.unconfirmedSubmission, null);
});

test("HIGH-18: completed elsewhere, or an account switch mid-check, adds no practice time", async () => {
    let reply = async () => json({ error: { code: "TASK_ALREADY_COMPLETED" } }, 409);
    const first = connected((route) => (route === EVALUATE ? reply() : null));
    assert.equal((await submit(first.sw, await enterFeed(first.sw))).outcome, "already_resolved");
    assert.equal(first.count("/api/telemetry/sessions"), 0);

    const second = connected((route) => (route === EVALUATE ? reply() : null));
    reply = async () => {
        second.sw.storageData.syncConfig = signedIn("user-B", "token-B");
        return json({ isCorrect: true });
    };
    const result = await submit(second.sw, await enterFeed(second.sw));
    assert.match(result.feedback, /account changed/);
    assert.equal(second.sw.storageData.syncConfig.userId, "user-B");
    assert.equal(second.count("/api/telemetry/sessions"), 0);
});

test("HIGH-15: an empty cache retries quickly, then by alarm, a limited number of times", async () => {
    const { sw, timers, count } = connected((route) =>
        route === "/api/tasks/sync" ? json({ tasks: [], availableTaskIds: [], replenishmentInProgress: true }) : null
    );
    const RETRY = "scrollshift_replenishment_retry";
    await sw.context.prefetchTasksFromBackend();
    assert.deepEqual(timers.pending(), [3500]);
    await sw.context.prefetchTasksFromBackend(); // joins the pending retry
    assert.deepEqual(timers.pending(), [3500]);

    await timers.fire(3500);
    await timers.fire(10000);
    for (let i = 0; i < 3; i += 1) {
        assert.ok(sw.alarms[RETRY], "longer waits use an alarm, which outlives the worker");
        delete sw.alarms[RETRY];
        sw.fireAlarm(RETRY);
        await pause();
    }
    assert.equal(sw.alarms[RETRY], undefined);
    assert.deepEqual(timers.pending(), []);
    assert.equal(count("/api/tasks/sync"), 7); // two direct syncs and five retries

    sw.storageData.replenishmentRetry.nextAt = Date.now(); // the last wait has passed
    await sw.context.prefetchTasksFromBackend(); // a later trigger starts over
    assert.deepEqual(timers.pending(), [3500]);
});

test("HIGH-15: failed syncs retry only while no task is cached, and recovery clears the retry", async () => {
    let mode = "offline";
    const { sw, timers } = connected((route) => {
        if (route !== "/api/tasks/sync") return null;
        if (mode === "offline") return Promise.reject(new Error("offline"));
        if (mode === "unauthorised") return json({}, 401);
        if (mode === "busy") return json({}, 503);
        return null;
    });
    await sw.context.prefetchTasksFromBackend();
    assert.deepEqual(timers.pending(), [3500]);

    mode = "busy";
    await timers.fire(3500);
    assert.deepEqual(timers.pending(), [10000]);

    mode = "online";
    await timers.fire(10000);
    assert.deepEqual(timers.pending(), []);
    assert.equal(sw.storageData.replenishmentRetry, null);

    mode = "offline"; // a task is cached now
    await sw.context.prefetchTasksFromBackend();
    assert.deepEqual(timers.pending(), []);

    const signedOut = connected((route) => (route === "/api/tasks/sync" ? json({}, 401) : null));
    await signedOut.sw.context.prefetchTasksFromBackend();
    assert.deepEqual(signedOut.timers.pending(), []);
});

const extensionJwt = (sub, issuedDaysAgo, lifeDays = 7) => {
    const iat = Math.floor(Date.now() / 1000) - issuedDaysAgo * 86_400;
    return `h.${Buffer.from(JSON.stringify({ sub, iat, exp: iat + lifeDays * 86_400 })).toString("base64url")}.s`;
};
const signedInStorage = (authToken) => ({
    syncConfig: { backendUrl: "http://localhost:4000", userId: "user-A", authToken, shapingWeek: 3 }
});

test("the extension renews an ageing token and keeps the rest of its settings", async () => {
    const renewed = extensionJwt("user-A", 0);
    const calls = [];
    const sw = createChromeBackgroundHarness({
        storageData: signedInStorage(extensionJwt("user-A", 5)),
        fetchImpl: async (url) => {
            calls.push(String(url));
            const body = String(url).endsWith("/api/auth/renew") ? { authToken: renewed } : {};
            return { ok: true, status: 200, json: async () => body };
        }
    });
    await sw.context.maintainSession();
    assert.ok(calls.some((url) => url.endsWith("/api/auth/renew")));
    assert.equal(sw.storageData.syncConfig.authToken, renewed);
    assert.equal(sw.storageData.syncConfig.shapingWeek, 3);
    assert.equal(sw.badge.text, "");
});

test("an expired or refused sign-in shows a badge and keeps the queued telemetry", async () => {
    for (const token of [extensionJwt("user-A", 8), extensionJwt("user-A", 5)]) {
        const sw = createChromeBackgroundHarness({
            storageData: {
                ...signedInStorage(token),
                pendingSyncActions: [{ actionId: "a1", type: "TELEMETRY_SESSION", userId: "user-A", attempts: 0 }]
            },
            fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) })
        });
        await sw.context.maintainSession();
        assert.equal(sw.badge.text, "!");
        assert.equal(sw.storageData.pendingSyncActions.length, 1);
    }
});

test("deleting the account removes this browser's queued data for it only", async () => {
    const queuedFor = (userId) => ({ actionId: userId, type: "TELEMETRY_SESSION", userId });
    const sw = createChromeBackgroundHarness({
        storageData: {
            ...signedInStorage("token-A"),
            pendingSyncActions: [queuedFor("user-A")],
            pendingSyncActionsByUser: { "user-B": [queuedFor("user-B")] },
            eventLog: [{ type: "FEED" }]
        },
        fetchImpl: async () => { throw new Error("no upload expected"); }
    });
    const reply = await sw.sendDashboardMessage({ type: "ACCOUNT_DELETED", userId: "user-A" });
    assert.equal(reply.ok, true);
    assert.equal(sw.storageData.syncConfig, null);
    assert.equal(sw.storageData.pendingSyncActions.length, 0);
    assert.equal(sw.storageData.pendingSyncActionsByUser["user-A"], undefined);
    assert.equal(sw.storageData.pendingSyncActionsByUser["user-B"].length, 1);
    assert.equal(sw.storageData.eventLog.length, 0);
});
