// [Task Vault] Unit tests for task-vault.js and background.js integration.
// Uses a lightweight in-memory IndexedDB mock (no browser or npm packages needed).
// Run with: node --test tests/task-vault.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT_DIR = path.resolve(__dirname, "..");

const {
    TASK_VAULT_DB_NAME,
    TASK_VAULT_DB_VERSION,
    TASK_STORE_NAME,
    TASK_CACHE_STATUS,
    TASK_SOURCE,
    TaskVaultError,
    normalizeMicroTask,
    buildCacheRecord,
    mergeTaskRecord,
    applyTaskStatus,
    selectAvailableTask,
    toMicroTaskPayload,
    openTaskVault,
    initTaskVault,
    cleanupLegacyFallbackTasks,
    insertTasks,
    upsertTasks,
    getAvailableTask,
    getTask,
    getAllTasks,
    DEFAULT_SKIP_COOLDOWN_MS,
    markTaskStatus,
    markTaskSkipped,
    closeTaskVault
} = require("../task-vault.js");

const SAMPLE_BACKEND_TASKS = [
    {
        task_id: "gemini_js_001",
        user_id: null,
        target_domain: "JavaScript",
        skill_tier: "Week_1_Recall",
        task_type: "multiple_choice",
        prompt: "What is the output of `typeof null` in JavaScript?",
        code_snippet: "console.log(typeof null);",
        options: ["\"null\"", "\"object\"", "\"undefined\"", "\"boolean\""],
        expected_answer: "\"object\"",
        estimated_duration_sec: 15,
        target_workspace_uri: "vscode://"
    },
    {
        task_id: "gemini_js_002",
        user_id: null,
        target_domain: "JavaScript",
        skill_tier: "Week_1_Recall",
        task_type: "multiple_choice",
        prompt: "What does `[1, 2, 3].length` return?",
        code_snippet: "console.log([1, 2, 3].length);",
        options: ["2", "3", "4", "undefined"],
        expected_answer: "3",
        estimated_duration_sec: 15,
        target_workspace_uri: "vscode://"
    },
    {
        task_id: "gemini_js_003",
        user_id: null,
        target_domain: "JavaScript",
        skill_tier: "Week_1_Recall",
        task_type: "multiple_choice",
        prompt: "What is the result of `\"5\" + 2` in JavaScript?",
        code_snippet: "console.log(\"5\" + 2);",
        options: ["7", "\"52\"", "NaN", "TypeError"],
        expected_answer: "\"52\"",
        estimated_duration_sec: 15,
        target_workspace_uri: "vscode://"
    }
];

// ---------------------------------------------------------------------------
// Minimal in-memory IndexedDB mock supporting the API used by task-vault.js.
// ---------------------------------------------------------------------------

function makeDomError(name, message) {
    const err = new Error(message || name);
    err.name = name;
    return err;
}

function createFakeIndexedDB({ failOpen = false, failTransaction = false, failPut = false, forceConstraintOnAdd = false } = {}) {
    const databases = new Map();

    function makeRequest() {
        return {
            result: undefined,
            error: null,
            onsuccess: null,
            onerror: null,
            onupgradeneeded: null,
            onblocked: null,
            transaction: null
        };
    }

    function createDatabase(name) {
        const dbData = {
            name,
            version: 0,
            stores: new Map()
        };
        databases.set(name, dbData);
        return dbData;
    }

    function makeDatabaseHandle(dbData) {
        let closed = false;
        const handle = {
            get name() { return dbData.name; },
            get version() { return dbData.version; },
            get objectStoreNames() {
                const names = Array.from(dbData.stores.keys());
                return { contains: (n) => names.includes(n), length: names.length };
            },
            onversionchange: null,
            onclose: null,
            createObjectStore(storeName, options = {}) {
                if (dbData.stores.has(storeName)) {
                    throw makeDomError("ConstraintError", `Store ${storeName} exists`);
                }
                const storeMeta = {
                    name: storeName,
                    keyPath: options.keyPath,
                    indexes: new Map(),
                    records: new Map()
                };
                dbData.stores.set(storeName, storeMeta);
                return {
                    name: storeName,
                    keyPath: options.keyPath,
                    createIndex(indexName, keyPath, indexOptions = {}) {
                        storeMeta.indexes.set(indexName, {
                            name: indexName,
                            keyPath,
                            unique: Boolean(indexOptions.unique)
                        });
                    }
                };
            },
            transaction(storeName, mode = "readonly") {
                if (closed) {
                    throw makeDomError("InvalidStateError", "Database connection is closed");
                }
                if (failTransaction) {
                    throw makeDomError("TransactionInactiveError", "Simulated transaction failure");
                }
                const storeMeta = dbData.stores.get(storeName);
                if (!storeMeta) {
                    throw makeDomError("NotFoundError", `Store ${storeName} not found`);
                }

                // Snapshot for rollback on abort.
                const snapshot = mode === "readwrite"
                    ? new Map(Array.from(storeMeta.records.entries()).map(([k, v]) => [k, structuredClone(v)]))
                    : null;

                let aborted = false;
                let finished = false;
                let pending = 0;

                const tx = {
                    mode,
                    error: null,
                    oncomplete: null,
                    onabort: null,
                    onerror: null,
                    abort() {
                        if (finished || aborted) return;
                        aborted = true;
                        finished = true;
                        if (snapshot) {
                            storeMeta.records = snapshot;
                        }
                        queueMicrotask(() => {
                            if (tx.onabort) tx.onabort({ target: tx });
                        });
                    },
                    objectStore(name) {
                        if (name !== storeName) {
                            throw makeDomError("NotFoundError", `Store ${name} not in transaction`);
                        }

                        const schedule = (fn) => {
                            const req = makeRequest();
                            req.transaction = tx;
                            pending += 1;

                            queueMicrotask(() => {
                                if (aborted || finished) return;
                                try {
                                    req.result = fn();
                                    if (req.onsuccess) req.onsuccess({ target: req });
                                } catch (error) {
                                    req.error = error;
                                    let defaultPrevented = false;
                                    let propagationStopped = false;
                                    const event = {
                                        target: req,
                                        preventDefault() { defaultPrevented = true; },
                                        stopPropagation() { propagationStopped = true; }
                                    };
                                    if (req.onerror) req.onerror(event);
                                    if (!propagationStopped && tx.onerror) tx.onerror(event);
                                    if (!defaultPrevented) {
                                        tx.error = error;
                                        tx.abort();
                                        return;
                                    }
                                } finally {
                                    pending -= 1;
                                    if (!aborted && !finished && pending === 0) {
                                        finished = true;
                                        if (tx.oncomplete) tx.oncomplete({ target: tx });
                                    }
                                }
                            });

                            return req;
                        };

                        return {
                            get(key) {
                                return schedule(() => {
                                    const value = storeMeta.records.get(key);
                                    return value === undefined ? undefined : structuredClone(value);
                                });
                            },
                            getAll() {
                                return schedule(() => Array.from(storeMeta.records.values(), (v) => structuredClone(v)));
                            },
                            add(value) {
                                return schedule(() => {
                                    if (mode !== "readwrite") {
                                        throw makeDomError("ReadOnlyError", "Transaction is readonly");
                                    }
                                    const key = value[storeMeta.keyPath];
                                    if (forceConstraintOnAdd || storeMeta.records.has(key)) {
                                        throw makeDomError("ConstraintError", `Key ${key} already exists`);
                                    }
                                    storeMeta.records.set(key, structuredClone(value));
                                    return key;
                                });
                            },
                            delete(key) {
                                return schedule(() => {
                                    if (mode !== "readwrite") {
                                        throw makeDomError("ReadOnlyError", "Transaction is readonly");
                                    }
                                    storeMeta.records.delete(key);
                                    return undefined;
                                });
                            },
                            put(value) {
                                return schedule(() => {
                                    if (mode !== "readwrite") {
                                        throw makeDomError("ReadOnlyError", "Transaction is readonly");
                                    }
                                    if (failPut) {
                                        throw makeDomError("QuotaExceededError", "Simulated put failure");
                                    }
                                    const key = value[storeMeta.keyPath];
                                    storeMeta.records.set(key, structuredClone(value));
                                    return key;
                                });
                            },
                            delete(key) {
                                return schedule(() => {
                                    if (mode !== "readwrite") {
                                        throw makeDomError("ReadOnlyError", "Transaction is readonly");
                                    }
                                    storeMeta.records.delete(key);
                                    return undefined;
                                });
                            },
                            index(indexName) {
                                const indexMeta = storeMeta.indexes.get(indexName);
                                if (!indexMeta) {
                                    throw makeDomError("NotFoundError", `Index ${indexName} not found`);
                                }
                                return {
                                    getAll(query) {
                                        return schedule(() => {
                                            const all = Array.from(storeMeta.records.values());
                                            const matches = query === undefined
                                                ? all
                                                : all.filter((item) => item[indexMeta.keyPath] === query);
                                            return matches.map((v) => structuredClone(v));
                                        });
                                    }
                                };
                            }
                        };
                    }
                };

                return tx;
            },
            close() {
                closed = true;
            }
        };

        return handle;
    }

    const factory = {
        open(name, version = 1) {
            const req = makeRequest();

            queueMicrotask(() => {
                if (failOpen) {
                    req.error = makeDomError("UnknownError", "Simulated open failure");
                    if (req.onerror) req.onerror({ target: req });
                    return;
                }

                const existing = databases.get(name);
                const dbData = existing || createDatabase(name);
                const oldVersion = dbData.version;
                const handle = makeDatabaseHandle(dbData);

                if (version > oldVersion) {
                    dbData.version = version;
                    req.result = handle;
                    const upgradeTx = {
                        aborted: false,
                        abort() {
                            this.aborted = true;
                        }
                    };
                    req.transaction = upgradeTx;

                    if (req.onupgradeneeded) {
                        req.onupgradeneeded({ oldVersion, newVersion: version, target: req });
                    }

                    if (upgradeTx.aborted) {
                        if (!existing) databases.delete(name);
                        req.error = makeDomError("AbortError", "Upgrade aborted");
                        if (req.onerror) req.onerror({ target: req });
                        return;
                    }
                }

                req.result = handle;
                if (req.onsuccess) req.onsuccess({ target: req });
            });

            return req;
        },
        _getDatabaseMeta(name) {
            return databases.get(name);
        }
    };

    return factory;
}

async function withMockIndexedDB(factory, run) {
    const previous = globalThis.indexedDB;
    await closeTaskVault();
    globalThis.indexedDB = factory;
    try {
        return await run();
    } finally {
        await closeTaskVault();
        if (previous === undefined) {
            delete globalThis.indexedDB;
        } else {
            globalThis.indexedDB = previous;
        }
    }
}

// ---------------------------------------------------------------------------
// 1. Pure helper tests
// ---------------------------------------------------------------------------

test("normalizeMicroTask handles flat, Listing 3.1 nested, and WP2 row shapes", () => {
    const flat = normalizeMicroTask({
        task_id: "t1",
        target_domain: "JavaScript",
        skill_tier: "Week_1_Recall",
        task_type: "multiple_choice",
        prompt: "What is 1 + 1?",
        options: ["1", "2"],
        expected_answer: "2",
        estimated_duration_sec: 15
    });
    assert.equal(flat.task_id, "t1");
    assert.equal(flat.prompt, "What is 1 + 1?");
    assert.deepEqual(flat.options, ["1", "2"]);
    assert.equal(flat.estimated_duration_sec, 15);

    const listing31 = normalizeMicroTask({
        user_id: "usr_88214",
        target_domain: "Go Programming",
        skill_tier: "Week_2_Recall",
        micro_task: {
            task_id: "go_task_302",
            task_type: "code_reading",
            prompt: "What will be printed?",
            code_snippet: "fmt.Println(len(\"GoLang\"))",
            expected_answer: "6",
            estimated_duration_sec: 30,
            target_workspace_uri: "vscode://"
        }
    });
    assert.equal(listing31.task_id, "go_task_302");
    assert.equal(listing31.user_id, "usr_88214");
    assert.equal(listing31.target_domain, "Go Programming");
    assert.equal(listing31.skill_tier, "Week_2_Recall");
    assert.equal(listing31.estimated_duration_sec, 30);

    const wp2Row = normalizeMicroTask({
        task_id: "wp2_1",
        prompt_text: "Explain slices",
        est_duration_sec: 45
    });
    assert.equal(wp2Row.prompt, "Explain slices");
    assert.equal(wp2Row.estimated_duration_sec, 45);

    assert.equal(normalizeMicroTask(null), null);
    assert.equal(normalizeMicroTask({ task_id: "", prompt: "x" }), null);
    assert.equal(normalizeMicroTask({ task_id: "x", prompt: "   " }), null);
});

test("buildCacheRecord, mergeTaskRecord, and applyTaskStatus preserve lifecycle timestamps", () => {
    const payload = normalizeMicroTask(SAMPLE_BACKEND_TASKS[0]);
    const record = buildCacheRecord(payload, { source: TASK_SOURCE.BACKEND, now: 1000 });
    assert.equal(record.cache_status, TASK_CACHE_STATUS.AVAILABLE);
    assert.equal(record.cached_at, 1000);
    assert.equal(record.consumed_at, null);
    assert.equal(record.resolved_at, null);

    const consumed = applyTaskStatus(record, TASK_CACHE_STATUS.CONSUMED, 2000);
    assert.equal(consumed.cache_status, TASK_CACHE_STATUS.CONSUMED);
    assert.equal(consumed.consumed_at, 2000);
    assert.equal(consumed.resolved_at, null);

    const completed = applyTaskStatus(consumed, TASK_CACHE_STATUS.COMPLETED, 3000);
    assert.equal(completed.cache_status, TASK_CACHE_STATUS.COMPLETED);
    assert.equal(completed.consumed_at, 2000);
    assert.equal(completed.resolved_at, 3000);

    const merged = mergeTaskRecord(
        completed,
        { ...payload, prompt: "Updated prompt?" },
        { source: TASK_SOURCE.BACKEND, now: 4000 }
    );
    assert.equal(merged.prompt, "Updated prompt?");
    assert.equal(merged.cache_status, TASK_CACHE_STATUS.COMPLETED);
    assert.equal(merged.cached_at, 1000);
    assert.equal(merged.consumed_at, 2000);
    assert.equal(merged.resolved_at, 3000);
    assert.equal(merged.updated_at, 4000);
    assert.equal(merged.source, TASK_SOURCE.BACKEND);

    assert.throws(() => applyTaskStatus(record, "bogus", 5000), TaskVaultError);
});

test("selectAvailableTask filters by status/criteria and picks oldest deterministically", () => {
    const records = [
        { task_id: "b", target_domain: "Go", skill_tier: "Week_1_Recall", task_type: "quiz", cache_status: "available", cached_at: 200 },
        { task_id: "a", target_domain: "JS", skill_tier: "Week_1_Recall", task_type: "quiz", cache_status: "consumed", cached_at: 100 },
        { task_id: "c", target_domain: "JS", skill_tier: "Week_1_Recall", task_type: "quiz", cache_status: "available", cached_at: 200 },
        { task_id: "d", target_domain: "JS", skill_tier: "Week_2_Recall", task_type: "code_reading", cache_status: "available", cached_at: 50 }
    ];

    assert.equal(selectAvailableTask(records).task_id, "d");
    assert.equal(selectAvailableTask(records, { skillTier: "Week_1_Recall" }).task_id, "b");
    assert.equal(selectAvailableTask(records, { targetDomain: "JS", skillTier: "Week_1_Recall" }).task_id, "c");
    assert.equal(selectAvailableTask(records, { targetDomain: "Rust" }), null);
});

test("toMicroTaskPayload strips cache metadata and selectAvailableTask excludes legacy seed tasks", () => {
    const record = buildCacheRecord(normalizeMicroTask(SAMPLE_BACKEND_TASKS[0]), { source: TASK_SOURCE.BACKEND, now: 100 });
    const payload = toMicroTaskPayload(record);

    assert.equal(payload.task_id, "gemini_js_001");
    assert.equal("cache_status" in payload, false);
    assert.equal("cached_at" in payload, false);

    const legacySeedRecord = buildCacheRecord(
        normalizeMicroTask({ ...SAMPLE_BACKEND_TASKS[1], task_id: "fallback_js_001" }),
        { source: TASK_SOURCE.SEED, now: 50 }
    );
    assert.equal(selectAvailableTask([legacySeedRecord]), null);
    assert.equal(selectAvailableTask([legacySeedRecord, record]).task_id, "gemini_js_001");
});

// ---------------------------------------------------------------------------
// 2. IndexedDB vault operations (via in-memory IndexedDB mock)
// ---------------------------------------------------------------------------

test("initTaskVault creates micro_tasks store and required indexes without seeding hardcoded fallback tasks", async () => {
    const fakeIDB = createFakeIndexedDB();

    await withMockIndexedDB(fakeIDB, async () => {
        const db = await initTaskVault();
        assert.ok(db);

        const dbMeta = fakeIDB._getDatabaseMeta(TASK_VAULT_DB_NAME);
        assert.ok(dbMeta);
        assert.equal(dbMeta.version, TASK_VAULT_DB_VERSION);

        const storeMeta = dbMeta.stores.get(TASK_STORE_NAME);
        assert.ok(storeMeta);
        assert.equal(storeMeta.keyPath, "task_id");
        assert.equal(storeMeta.indexes.get("task_id").unique, true);
        assert.ok(storeMeta.indexes.has("target_domain"));
        assert.ok(storeMeta.indexes.has("skill_tier"));
        assert.ok(storeMeta.indexes.has("task_type"));
        assert.ok(storeMeta.indexes.has("cache_status"));

        const all = await getAllTasks();
        assert.equal(all.length, 0);
        assert.equal(await getAvailableTask(), null);
    });
});

test("insertTasks, upsertTasks, getAvailableTask, and markTaskStatus work end to end", async () => {
    const fakeIDB = createFakeIndexedDB();

    await withMockIndexedDB(fakeIDB, async () => {
        await initTaskVault();

        const inserted = await insertTasks([
            { task_id: "be_1", target_domain: "Go", skill_tier: "Week_2_Recall", task_type: "code_reading", prompt: "Go len?", estimated_duration_sec: 30 },
            { task_id: "", prompt: "invalid" }
        ], { source: TASK_SOURCE.BACKEND, now: 9000 });
        assert.deepEqual(inserted, { inserted: 1, existing: 0, skipped: 1 });

        const picked = await getAvailableTask({ targetDomain: "Go" });
        assert.equal(picked.task_id, "be_1");
        assert.equal("cache_status" in picked, false);

        assert.equal(await markTaskStatus("be_1", TASK_CACHE_STATUS.CONSUMED, 9100), true);
        assert.equal(await getAvailableTask({ targetDomain: "Go" }), null);

        // Upsert refreshes content while keeping cache_status = consumed.
        const upserted = await upsertTasks([
            { task_id: "be_1", target_domain: "Go", skill_tier: "Week_2_Recall", task_type: "code_reading", prompt: "Go len()?", estimated_duration_sec: 30 },
            { task_id: "be_2", target_domain: "Go", skill_tier: "Week_2_Recall", task_type: "code_reading", prompt: "Go cap()?", estimated_duration_sec: 30 }
        ], { source: TASK_SOURCE.BACKEND, now: 9200 });
        assert.deepEqual(upserted, { inserted: 1, updated: 1, skipped: 0 });

        const refreshed = await getTask("be_1");
        assert.equal(refreshed.prompt, "Go len()?");
        assert.equal(refreshed.cache_status, TASK_CACHE_STATUS.CONSUMED);

        assert.equal(await markTaskStatus("be_1", TASK_CACHE_STATUS.DISMISSED, 9300), true);
        assert.equal((await getTask("be_1")).cache_status, TASK_CACHE_STATUS.DISMISSED);
        assert.equal(await markTaskStatus("missing_id", TASK_CACHE_STATUS.COMPLETED, 9400), false);
    });
});

test("closing and reopening vault simulates a service-worker restart without losing tasks", async () => {
    const fakeIDB = createFakeIndexedDB();

    await withMockIndexedDB(fakeIDB, async () => {
        await initTaskVault();
        await insertTasks(SAMPLE_BACKEND_TASKS, { source: TASK_SOURCE.BACKEND, now: 1000 });
        await markTaskStatus("gemini_js_001", TASK_CACHE_STATUS.COMPLETED, 1234);

        await closeTaskVault();

        await initTaskVault();
        assert.equal((await getTask("gemini_js_001")).cache_status, TASK_CACHE_STATUS.COMPLETED);
        assert.equal((await getAvailableTask()).task_id, "gemini_js_002");
    });
});

test("task vault handles missing indexedDB, open errors, ConstraintError, and aborted transactions", async () => {
    const saved = globalThis.indexedDB;
    delete globalThis.indexedDB;
    await closeTaskVault();
    await assert.rejects(() => openTaskVault(), TaskVaultError);
    globalThis.indexedDB = saved;

    await withMockIndexedDB(createFakeIndexedDB({ failOpen: true }), async () => {
        await assert.rejects(() => initTaskVault(), TaskVaultError);
    });

    await withMockIndexedDB(createFakeIndexedDB({ forceConstraintOnAdd: true }), async () => {
        const summary = await insertTasks([SAMPLE_BACKEND_TASKS[0]], { source: TASK_SOURCE.BACKEND, now: 100 });
        assert.deepEqual(summary, { inserted: 0, existing: 1, skipped: 0 });
    });

    const failingPutIDB = createFakeIndexedDB({ failPut: true });
    await withMockIndexedDB(failingPutIDB, async () => {
        await initTaskVault();
        await insertTasks([SAMPLE_BACKEND_TASKS[0]], { source: TASK_SOURCE.BACKEND, now: 100 });
        await assert.rejects(() => markTaskStatus("gemini_js_001", TASK_CACHE_STATUS.COMPLETED, 200), TaskVaultError);
        // Aborted transaction must leave the original record intact.
        assert.equal((await getTask("gemini_js_001")).cache_status, TASK_CACHE_STATUS.AVAILABLE);
    });
});

// ---------------------------------------------------------------------------
// 3. background.js + session-manager.js + task-vault.js integration tests
// ---------------------------------------------------------------------------

function createServiceWorkerHarness({ storageData = {}, indexedDBFactory = createFakeIndexedDB(), startTime = 1_000 } = {}) {
    let now = startTime;
    let uuidCounter = 0;
    const listeners = {
        installed: [],
        message: [],
        tabRemoved: []
    };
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
        structuredClone,
        setTimeout,
        clearTimeout,
        crypto: { randomUUID: () => `uuid_${++uuidCounter}` },
        indexedDB: indexedDBFactory,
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

    function sendMessage(message, tabId = 1) {
        return new Promise((resolve) => {
            let responded = false;
            const sendResponse = (response) => {
                responded = true;
                resolve(response);
            };

            for (const listener of listeners.message) {
                const keepOpen = listener(message, { tab: { id: tabId } }, sendResponse);
                if (keepOpen === true) {
                    return;
                }
            }

            if (!responded) resolve(undefined);
        });
    }

    return {
        context,
        storageData,
        sentToTabs,
        indexedDBFactory,
        advance(ms) { now += ms; },
        async fireInstalled() {
            for (const fn of listeners.installed) fn();
            await context.initTaskVault();
        },
        sendMessage,
        async getVaultTasks() {
            await context.initTaskVault();
            return context.getAllTasks();
        },
        async getVaultTask(taskId) {
            await context.initTaskVault();
            return context.getTask(taskId);
        },
        prefetch(tasks) {
            return context.prefetchTasksFromBackend(tasks);
        }
    };
}

test("background integration: new session fetches & consumes cached Gemini task, reload resumes same task, outcomes update vault", async () => {
    const MIN = 60 * 1000;
    const sw = createServiceWorkerHarness();
    await sw.fireInstalled();
    await sw.prefetch(SAMPLE_BACKEND_TASKS);

    // 1. Enter Shorts -> retrieves gemini_js_001 and marks it consumed.
    const d1 = await sw.sendMessage({
        type: "FEED_ENTERED",
        feedType: "YOUTUBE_SHORTS",
        candidateTask: { task_id: "spoofed", prompt: "Should be ignored" }
    }, 1);
    assert.equal(d1.isNewSession, true);
    assert.equal(d1.showIntervention, true);
    assert.equal(d1.task.task_id, "gemini_js_001");
    assert.equal((await sw.getVaultTask("gemini_js_001")).cache_status, "consumed");
    assert.equal((await sw.getVaultTask("gemini_js_002")).cache_status, "available");

    // 2. Reload while pending -> resumes gemini_js_001 without touching gemini_js_002.
    await sw.sendMessage({ type: "FEED_EXITED" }, 1);
    sw.advance(5_000);
    const d2 = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(d2.isNewSession, false);
    assert.equal(d2.resumed, true);
    assert.equal(d2.task.task_id, "gemini_js_001");
    assert.equal((await sw.getVaultTask("gemini_js_002")).cache_status, "available");

    // 3. Complete task -> vault record becomes completed.
    const completeRes = await sw.sendMessage({
        type: "TASK_COMPLETED",
        sessionId: d1.sessionId,
        taskId: "gemini_js_001"
    }, 1);
    assert.equal(completeRes.accepted, true);
    assert.equal((await sw.getVaultTask("gemini_js_001")).cache_status, "completed");

    // 4. Re-enter within inactivity window -> no intervention, no extra task consumed.
    await sw.sendMessage({ type: "FEED_EXITED" }, 1);
    sw.advance(30_000);
    const d3 = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
    assert.equal(d3.showIntervention, false);
    assert.equal((await sw.getVaultTask("gemini_js_002")).cache_status, "available");

    // 5. Leave past inactivity window -> new session gets gemini_js_002; dismissing marks dismissed (never completed).
    await sw.sendMessage({ type: "FEED_EXITED" }, 1);
    sw.advance(11 * MIN);
    const d4 = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 2);
    assert.equal(d4.isNewSession, true);
    assert.equal(d4.task.task_id, "gemini_js_002");
    assert.equal((await sw.getVaultTask("gemini_js_002")).cache_status, "consumed");

    const dismissRes = await sw.sendMessage({
        type: "TASK_DISMISSED",
        sessionId: d4.sessionId,
        taskId: "gemini_js_002"
    }, 2);
    assert.equal(dismissRes.accepted, true);
    assert.equal((await sw.getVaultTask("gemini_js_002")).cache_status, "dismissed");

    // 6. Simulate service-worker restart (new VM, same storage & IndexedDB, no onInstalled).
    const swRestarted = createServiceWorkerHarness({
        storageData: sw.storageData,
        indexedDBFactory: sw.indexedDBFactory,
        startTime: 1_000 + 30 * MIN
    });
    const d5 = await swRestarted.sendMessage({ type: "FEED_ENTERED", feedType: "REDDIT_FEED" }, 3);
    assert.equal(d5.isNewSession, true);
    assert.equal(d5.task.task_id, "gemini_js_003");
    assert.equal((await swRestarted.getVaultTask("gemini_js_001")).cache_status, "completed");
    assert.equal((await swRestarted.getVaultTask("gemini_js_002")).cache_status, "dismissed");
    assert.equal((await swRestarted.getVaultTask("gemini_js_003")).cache_status, "consumed");
});

test("background integration: exhausted vault returns null task gracefully without inventing fallback tasks", async () => {
    const MIN = 60 * 1000;
    const sw = createServiceWorkerHarness();
    await sw.fireInstalled();

    // Empty vault does not invent fallback_js_001.
    const dEmpty = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(dEmpty.isNewSession, true);
    assert.equal(dEmpty.showIntervention, true);
    assert.equal(dEmpty.task, null);

    // Pre-fetch placeholder with no backend returns not_configured.
    assert.deepEqual({ ...(await sw.prefetch()) }, { status: "not_configured", inserted: 0, updated: 0, skipped: 0 });

    // Pre-fetch placeholder with fetched tasks inserts them cleanly into the vault.
    const synced = await sw.prefetch([
        { task_id: "gemini_001", target_domain: "Python", skill_tier: "Week_1_Recall", task_type: "multiple_choice", prompt: "len('abc')?", options: ["2", "3"], expected_answer: "3", estimated_duration_sec: 15 }
    ]);
    assert.deepEqual({ ...synced }, { status: "synced", inserted: 1, updated: 0, skipped: 0 });
    assert.equal((await sw.getVaultTask("gemini_001")).cache_status, "available");

    await sw.sendMessage({ type: "FEED_EXITED" }, 1);
    sw.advance(11 * MIN);

    const dLoaded = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(dLoaded.task.task_id, "gemini_001");
});

test("background integration: IndexedDB failure fails safely without corrupting session state or fabricating tasks", async () => {
    const sw = createServiceWorkerHarness({
        indexedDBFactory: createFakeIndexedDB({ failOpen: true })
    });

    const d = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(d.isNewSession, true);
    assert.equal(d.showIntervention, true);
    assert.equal(d.task, null);
    assert.equal(sw.storageData.feedSessionState.session.intervention.status, "pending");

    const outcome = await sw.sendMessage({
        type: "TASK_DISMISSED",
        sessionId: d.sessionId,
        taskId: null
    }, 1);
    assert.equal(outcome.accepted, true);
    assert.equal(sw.storageData.feedSessionState.session.intervention.status, "dismissed");
});

test("background integration: WP2 backend sync caches Gemini tasks, prefers them over seed tasks, and reports outcomes", async () => {
    const geminiTaskId = "11111111-1111-4111-8111-111111111111";
    const fetchCalls = [];
    const fakeFetch = async (url, options = {}) => {
        fetchCalls.push({
            url,
            method: options.method || "GET",
            headers: options.headers || {},
            body: options.body ? JSON.parse(options.body) : null
        });

        if (url === "http://localhost:4000/api/tasks/sync") {
            return {
                ok: true,
                status: 200,
                async json() {
                    return {
                        tasks: [
                            {
                                task_id: geminiTaskId,
                                user_id: "22222222-2222-4222-8222-222222222222",
                                target_domain: "Python Programming",
                                skill_tier: "Week_1_Recall_beginner",
                                task_type: "multiple_choice",
                                prompt: "What does `len([1, 2, 3])` return in Python?",
                                code_snippet: "print(len([1, 2, 3]))",
                                options: ["2", "3", "4", "Error"],
                                expected_answer: "3",
                                estimated_duration_sec: 15,
                                explanation: "len() returns the item count."
                            }
                        ]
                    };
                }
            };
        }

        return { ok: true, status: 200, async json() { return { status: "ok" }; } };
    };

    const sw = createServiceWorkerHarness({
        storageData: {
            syncConfig: {
                backendUrl: "http://localhost:4000",
                userId: "22222222-2222-4222-8222-222222222222",
                authToken: "mock-extension-jwt-token"
            }
        }
    });
    sw.context.fetch = fakeFetch;
    await sw.fireInstalled();

    const syncResult = await sw.prefetch();
    assert.equal(syncResult.status, "synced");
    assert.equal(syncResult.inserted, 1);

    // Next feed entry prefers the synced Gemini task over bundled fallback_js_001.
    const d = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(d.task.task_id, geminiTaskId);
    assert.equal(d.task.explanation, "len() returns the item count.");

    // Completing the Gemini task syncs PATCH /api/tasks/:id/status and POST /api/telemetry/events.
    await sw.sendMessage({ type: "TASK_COMPLETED", sessionId: d.sessionId, taskId: geminiTaskId }, 1);
    await new Promise((r) => setTimeout(r, 15));

    assert.ok(fetchCalls.some((c) => c.url.endsWith(`/api/tasks/${geminiTaskId}/status`) && c.method === "PATCH"));
    assert.ok(fetchCalls.some((c) => c.url.endsWith("/api/telemetry/events") && c.body.interactionStatus === "completed"));
    assert.ok(fetchCalls.every((c) => c.headers.Authorization === "Bearer mock-extension-jwt-token"));
    assert.ok(fetchCalls.every((c) => !("x-user-id" in c.headers)));
});

test("background integration: tasks completed on the dashboard are reconciled in IndexedDB and never re-presented", async () => {
    const dashboardCompletedId = "33333333-3333-4333-8333-333333333333";
    let syncPhase = 1;

    const fakeFetch = async (url) => {
        if (url === "http://localhost:4000/api/tasks/sync") {
            return {
                ok: true,
                status: 200,
                async json() {
                    if (syncPhase === 1) {
                        return {
                            tasks: [
                                {
                                    task_id: dashboardCompletedId,
                                    user_id: "22222222-2222-4222-8222-222222222222",
                                    target_domain: "JavaScript",
                                    skill_tier: "Week_1_Recall_beginner",
                                    task_type: "concept_recall",
                                    prompt: "Which keyword creates a block-scoped constant?",
                                    expected_answer: "const",
                                    estimated_duration_sec: 15
                                }
                            ],
                            resolvedTasks: []
                        };
                    }
                    // Phase 2: user completed the task on the dashboard
                    return {
                        tasks: [],
                        resolvedTasks: [
                            { task_id: dashboardCompletedId, status: "completed" }
                        ]
                    };
                }
            };
        }
        return { ok: true, status: 200, async json() { return { status: "ok" }; } };
    };

    const sw = createServiceWorkerHarness({
        storageData: {
            syncConfig: {
                backendUrl: "http://localhost:4000",
                userId: "22222222-2222-4222-8222-222222222222",
                authToken: "mock-extension-jwt-token"
            }
        }
    });
    sw.context.fetch = fakeFetch;
    await sw.fireInstalled();

    // 1. Initial sync caches the backend task as available in IndexedDB.
    await sw.prefetch();
    assert.equal((await sw.context.getTask(dashboardCompletedId)).cache_status, "available");

    // 2. Next sync receives resolvedTasks from backend -> marks it completed in IndexedDB.
    syncPhase = 2;
    const secondSync = await sw.prefetch();
    assert.equal(secondSync.reconciled, 1);
    assert.equal((await sw.context.getTask(dashboardCompletedId)).cache_status, "completed");

    // 3. Feed entry must NOT present the already-completed dashboard task or leak a demo task.
    const d = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(d.task, null);
});

test("background integration: SUBMIT_TASK_ANSWER evaluates via centralised backend, strips expected_answer, and only completes when backend confirms isCorrect", async () => {
    const backendTaskId = "44444444-4444-4444-8444-444444444444";
    const evalCalls = [];

    const fakeFetch = async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : null;

        if (url === "http://localhost:4000/api/tasks/sync") {
            return {
                ok: true,
                status: 200,
                async json() {
                    return {
                        tasks: [
                            {
                                task_id: backendTaskId,
                                user_id: "22222222-2222-4222-8222-222222222222",
                                target_domain: "Go Programming",
                                skill_tier: "Week_1_Recall_beginner",
                                task_type: "concept_recall",
                                prompt: "What is the zero value of an uninitialised bool in Go?",
                                estimated_duration_sec: 15
                            }
                        ],
                        resolvedTasks: []
                    };
                }
            };
        }

        if (url === `http://localhost:4000/api/tasks/${backendTaskId}/evaluate`) {
            evalCalls.push(body);
            if (body.submittedAnswer === "true") {
                return {
                    ok: true,
                    status: 200,
                    async json() {
                        return {
                            taskId: backendTaskId,
                            outcome: "incorrect",
                            isCorrect: false,
                            feedback: "Not quite. Think about what happens when a bool is declared without a value.",
                            explanation: null,
                            reflectionPrompt: null
                        };
                    }
                };
            }
            if (body.submittedAnswer === "maybe") {
                return {
                    ok: true,
                    status: 200,
                    async json() {
                        return {
                            taskId: backendTaskId,
                            outcome: "uncertain",
                            isCorrect: false,
                            feedback: "Please clarify your answer and try again.",
                            explanation: null,
                            reflectionPrompt: null
                        };
                    }
                };
            }
            return {
                ok: true,
                status: 200,
                async json() {
                    return {
                        taskId: backendTaskId,
                        outcome: "correct",
                        isCorrect: true,
                        feedback: "Correct!",
                        explanation: "In Go, uninitialised bool values default to false.",
                        reflectionPrompt: "Check your Go structs for zero-value defaults."
                    };
                }
            };
        }

        return { ok: true, status: 200, async json() { return { status: "ok" }; } };
    };

    const sw = createServiceWorkerHarness({
        storageData: {
            syncConfig: {
                backendUrl: "http://localhost:4000",
                userId: "22222222-2222-4222-8222-222222222222",
                authToken: "mock-extension-jwt-token"
            }
        }
    });
    sw.context.fetch = fakeFetch;
    await sw.fireInstalled();
    await sw.prefetch();

    // 1. Feed entry returns backend task WITHOUT exposing expected_answer to content script.
    const d = await sw.sendMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
    assert.equal(d.task.task_id, backendTaskId);
    assert.equal("expected_answer" in d.task, false);
    assert.equal((await sw.getVaultTask(backendTaskId)).cache_status, "consumed");

    // 2. Incorrect answer -> backend rejects, IndexedDB stays consumed, session remains pending.
    const wrongRes = await sw.sendMessage({
        type: "SUBMIT_TASK_ANSWER",
        sessionId: d.sessionId,
        taskId: backendTaskId,
        submittedAnswer: "true",
        feedType: "YOUTUBE_SHORTS"
    }, 1);
    assert.equal(wrongRes.isCorrect, false);
    assert.equal(wrongRes.outcome, "incorrect");
    assert.equal((await sw.getVaultTask(backendTaskId)).cache_status, "consumed");
    assert.equal(sw.storageData.feedSessionState.session.intervention.status, "pending");

    // 3. Uncertain answer -> still does NOT mark completed.
    const uncertainRes = await sw.sendMessage({
        type: "SUBMIT_TASK_ANSWER",
        sessionId: d.sessionId,
        taskId: backendTaskId,
        submittedAnswer: "maybe",
        feedType: "YOUTUBE_SHORTS"
    }, 1);
    assert.equal(uncertainRes.isCorrect, false);
    assert.equal(uncertainRes.outcome, "uncertain");
    assert.equal((await sw.getVaultTask(backendTaskId)).cache_status, "consumed");

    // 4. Correct answer -> backend confirms -> IndexedDB becomes completed & session resolves.
    const rightRes = await sw.sendMessage({
        type: "SUBMIT_TASK_ANSWER",
        sessionId: d.sessionId,
        taskId: backendTaskId,
        submittedAnswer: "it defaults to false",
        feedType: "YOUTUBE_SHORTS"
    }, 1);
    assert.equal(rightRes.isCorrect, true);
    assert.equal(rightRes.outcome, "correct");
    assert.equal(rightRes.explanation, "In Go, uninitialised bool values default to false.");
    assert.equal(rightRes.reflectionPrompt, "Check your Go structs for zero-value defaults.");
    assert.equal((await sw.getVaultTask(backendTaskId)).cache_status, "completed");
    assert.equal(sw.storageData.feedSessionState.session.intervention.status, "completed");
    assert.equal(evalCalls.length, 3);
    assert.equal(evalCalls[2].source, "extension");
});

test("skip-for-now retains task as available with cooldown, avoids immediate repeat, and allows later re-delivery", async () => {
    closeTaskVault();
    globalThis.indexedDB = createFakeIndexedDB();

    await initTaskVault();
    await insertTasks(
        [
            {
                task_id: "skip_t1",
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall",
                task_type: "concept_recall",
                prompt: "First task",
                expected_answer: "1"
            },
            {
                task_id: "skip_t2",
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall",
                task_type: "concept_recall",
                prompt: "Second task",
                expected_answer: "2"
            }
        ],
        { source: TASK_SOURCE.BACKEND, now: 1000 }
    );

    // Present skip_t1 -> consumed -> user clicks Skip for now at t = 2000
    await markTaskStatus("skip_t1", TASK_CACHE_STATUS.CONSUMED, 1500);
    assert.equal(await markTaskSkipped("skip_t1", 2000), true);

    const skippedRecord = await getTask("skip_t1");
    assert.equal(skippedRecord.cache_status, TASK_CACHE_STATUS.AVAILABLE);
    assert.equal(skippedRecord.consumed_at, null);
    assert.equal(skippedRecord.resolved_at, null);
    assert.equal(skippedRecord.skipped_at, 2000);

    // Next selection within cooldown picks skip_t2 instead of repeating skip_t1
    const nextWithinCooldown = await getAvailableTask({ now: 3000 });
    assert.equal(nextWithinCooldown.task_id, "skip_t2");

    // Once skip_t2 is also skipped (or completed), skip_t1 is eligible again
    await markTaskSkipped("skip_t2", 3500);
    const afterCooldown = selectAvailableTask(
        [skippedRecord, await getTask("skip_t2")],
        { now: 2000 + DEFAULT_SKIP_COOLDOWN_MS + 1 }
    );
    assert.equal(afterCooldown.task_id, "skip_t1");

    await markTaskStatus("skip_t2", TASK_CACHE_STATUS.COMPLETED, 4000);
    const onlySkippedLeft = await getAvailableTask({ now: 5000 });
    assert.equal(onlySkippedLeft.task_id, "skip_t1");
    closeTaskVault();
});

test("cleanupLegacyFallbackTasks removes legacy fallback_js_ and seed records while preserving Gemini tasks and history", async () => {
    const fakeIDB = createFakeIndexedDB();

    await withMockIndexedDB(fakeIDB, async () => {
        await initTaskVault();

        // Insert legacy fallback records (both fallback_js_ prefix and seed source)
        await insertTasks(
            [
                { task_id: "fallback_js_001", target_domain: "JavaScript", skill_tier: "Week_1_Recall", task_type: "multiple_choice", prompt: "Legacy 1", expected_answer: "1" },
                { task_id: "fallback_js_002", target_domain: "JavaScript", skill_tier: "Week_1_Recall", task_type: "multiple_choice", prompt: "Legacy 2", expected_answer: "2" },
                { task_id: "legacy_seed_other", target_domain: "JavaScript", skill_tier: "Week_1_Recall", task_type: "multiple_choice", prompt: "Legacy Seed", expected_answer: "3" }
            ],
            { source: TASK_SOURCE.SEED, now: 1000 }
        );

        // Insert legitimate Gemini/backend tasks in available, completed, dismissed, and skipped states
        await insertTasks(
            [
                { task_id: "gem-avail", user_id: "u1", target_domain: "Backend Development", skill_tier: "Week_1_Recall", task_type: "concept_recall", prompt: "Gemini available", expected_answer: "a" },
                { task_id: "gem-comp", user_id: "u1", target_domain: "Backend Development", skill_tier: "Week_1_Recall", task_type: "concept_recall", prompt: "Gemini completed", expected_answer: "b" },
                { task_id: "gem-dism", user_id: "u1", target_domain: "Backend Development", skill_tier: "Week_1_Recall", task_type: "concept_recall", prompt: "Gemini dismissed", expected_answer: "c" },
                { task_id: "gem-skip", user_id: "u1", target_domain: "Backend Development", skill_tier: "Week_1_Recall", task_type: "concept_recall", prompt: "Gemini skipped", expected_answer: "d" }
            ],
            { source: TASK_SOURCE.BACKEND, now: 2000 }
        );
        await markTaskStatus("gem-comp", TASK_CACHE_STATUS.COMPLETED, 2100);
        await markTaskStatus("gem-dism", TASK_CACHE_STATUS.DISMISSED, 2200);
        await markTaskSkipped("gem-skip", 2300);

        // Re-initializing vault runs cleanup idempotently
        await closeTaskVault();
        await initTaskVault();

        assert.equal(await getTask("fallback_js_001"), null);
        assert.equal(await getTask("fallback_js_002"), null);
        assert.equal(await getTask("legacy_seed_other"), null);

        assert.equal((await getTask("gem-avail")).cache_status, TASK_CACHE_STATUS.AVAILABLE);
        assert.equal((await getTask("gem-comp")).cache_status, TASK_CACHE_STATUS.COMPLETED);
        assert.equal((await getTask("gem-dism")).cache_status, TASK_CACHE_STATUS.DISMISSED);
        const skipped = await getTask("gem-skip");
        assert.equal(skipped.cache_status, TASK_CACHE_STATUS.AVAILABLE);
        assert.equal(skipped.skipped_at, 2300);

        // Running cleanup again is safe and deletes 0 records
        const secondPass = await cleanupLegacyFallbackTasks();
        assert.deepEqual(secondPass, { deleted: 0 });
        assert.equal((await getAllTasks()).length, 4);
    });
});

test("selectAvailableTask filters by latest targetDomain case-insensitively without deleting historical tasks", () => {
    const records = [
        {
            task_id: "old_be_avail",
            user_id: "u1",
            target_domain: "Backend Development",
            skill_tier: "Week_1_Recall",
            task_type: "concept_recall",
            cache_status: TASK_CACHE_STATUS.AVAILABLE,
            source: TASK_SOURCE.BACKEND,
            cached_at: 100
        },
        {
            task_id: "old_be_comp",
            user_id: "u1",
            target_domain: "Backend Development",
            skill_tier: "Week_1_Recall",
            task_type: "concept_recall",
            cache_status: TASK_CACHE_STATUS.COMPLETED,
            source: TASK_SOURCE.BACKEND,
            cached_at: 50
        },
        {
            task_id: "new_dsa_avail",
            user_id: "u1",
            target_domain: "Data Structures & Algorithms",
            skill_tier: "Week_1_Recall",
            task_type: "concept_recall",
            cache_status: TASK_CACHE_STATUS.AVAILABLE,
            source: TASK_SOURCE.BACKEND,
            cached_at: 200
        }
    ];

    // Even before reconcileBackendVault prunes old_be_avail, filtering by targetDomain excludes it.
    const selected = selectAvailableTask(records, {
        userId: "u1",
        targetDomain: "data structures & algorithms",
        allowSeedFallback: false
    });
    assert.equal(selected.task_id, "new_dsa_avail");

    // If no new-domain tasks have arrived yet, old-domain available tasks are NOT selected.
    const noneYet = selectAvailableTask([records[0], records[1]], {
        userId: "u1",
        targetDomain: "Data Structures & Algorithms",
        allowSeedFallback: false
    });
    assert.equal(noneYet, null);
});
