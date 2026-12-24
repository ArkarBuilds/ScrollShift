import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTaskGenerationService } from "../src/services/task-generation.service.js";
import { createTestDatabase } from "./helpers/test-db.js";
import { insertMicroTasks } from "../src/queries/task.queries.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, "../..");

/**
 * Minimal in-memory IndexedDB compatible with `task-vault.js` for real end-to-end
 * service-worker integration testing against a live Express + PGlite server.
 */
function createFakeIndexedDB() {
    const databases = new Map();
    const tick = (fn) => Promise.resolve().then(fn);

    function createStoreApi(dbState, storeName, tx) {
        const storeMeta = dbState.stores.get(storeName);
        return {
            get(key) {
                const req = {};
                tx._schedule(() => {
                    req.result = storeMeta.records.has(key)
                        ? structuredClone(storeMeta.records.get(key))
                        : undefined;
                    if (req.onsuccess) req.onsuccess({ target: req });
                });
                return req;
            },
            getAll() {
                const req = {};
                tx._schedule(() => {
                    req.result = Array.from(storeMeta.records.values()).map((r) => structuredClone(r));
                    if (req.onsuccess) req.onsuccess({ target: req });
                });
                return req;
            },
            add(value) {
                const req = {};
                tx._schedule(() => {
                    const key = value[storeMeta.keyPath];
                    if (storeMeta.records.has(key)) {
                        req.error = { name: "ConstraintError", message: "Duplicate key" };
                        if (req.onerror) req.onerror({ target: req, preventDefault() {}, stopPropagation() {} });
                        return;
                    }
                    storeMeta.records.set(key, structuredClone(value));
                    req.result = key;
                    if (req.onsuccess) req.onsuccess({ target: req });
                });
                return req;
            },
            put(value) {
                const req = {};
                tx._schedule(() => {
                    const key = value[storeMeta.keyPath];
                    storeMeta.records.set(key, structuredClone(value));
                    req.result = key;
                    if (req.onsuccess) req.onsuccess({ target: req });
                });
                return req;
            },
            delete(key) {
                const req = {};
                tx._schedule(() => {
                    storeMeta.records.delete(key);
                    if (req.onsuccess) req.onsuccess({ target: req });
                });
                return req;
            },
            index(indexName) {
                const keyPath = storeMeta.indexes.get(indexName);
                return {
                    getAll(matchValue) {
                        const req = {};
                        tx._schedule(() => {
                            const matches = [];
                            for (const rec of storeMeta.records.values()) {
                                if (matchValue === undefined || rec[keyPath] === matchValue) {
                                    matches.push(structuredClone(rec));
                                }
                            }
                            req.result = matches;
                            if (req.onsuccess) req.onsuccess({ target: req });
                        });
                        return req;
                    }
                };
            }
        };
    }

    return {
        open(name, version = 1) {
            const req = {};
            tick(() => {
                let dbState = databases.get(name);
                const oldVersion = dbState ? dbState.version : 0;
                if (!dbState) {
                    dbState = { version, stores: new Map() };
                    databases.set(name, dbState);
                }

                const dbHandle = {
                    createObjectStore(storeName, { keyPath }) {
                        const meta = { keyPath, indexes: new Map(), records: new Map() };
                        dbState.stores.set(storeName, meta);
                        return {
                            createIndex(idxName, idxKeyPath) {
                                meta.indexes.set(idxName, idxKeyPath);
                            }
                        };
                    },
                    transaction(storeName) {
                        let pending = 0;
                        const tx = {
                            _schedule(fn) {
                                pending += 1;
                                tick(() => {
                                    fn();
                                    pending -= 1;
                                    if (pending === 0 && tx.oncomplete) {
                                        tx.oncomplete();
                                    }
                                });
                            },
                            objectStore: () => createStoreApi(dbState, storeName, tx),
                            abort() {
                                if (tx.onabort) tx.onabort();
                            }
                        };
                        return tx;
                    },
                    close() {}
                };

                req.result = dbHandle;
                if (oldVersion < version && req.onupgradeneeded) {
                    req.onupgradeneeded({ oldVersion, newVersion: version });
                }
                if (req.onsuccess) req.onsuccess({ target: req });
            });
            return req;
        }
    };
}

/**
 * Loads the REAL Chrome extension files (`background.js`, `session-manager.js`,
 * `task-vault.js`, `schedule-enforcer.js`) inside a VM wired to real HTTP `fetch`.
 */
function createRealExtensionHarness({
    storageData = {},
    indexedDBFactory = createFakeIndexedDB(),
    startTime = Date.parse("2026-12-23T01:00:00.000Z"),
    isOfflineRef = { offline: false }
} = {}) {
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

    const guardedFetch = async (url, options) => {
        if (isOfflineRef.offline) {
            throw new Error("Simulated offline network failure");
        }
        return globalThis.fetch(url, options);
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
        fetch: guardedFetch,
        crypto: { randomUUID: () => `sw_uuid_${++uuidCounter}` },
        indexedDB: indexedDBFactory,
        chrome: {
            storage: { local: storage },
            runtime: {
                onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
                onMessage: { addListener: (fn) => listeners.message.push(fn) }
            },
            tabs: {
                onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
                query: (_q, cb) => cb([]),
                sendMessage: async (tabId, msg) => {
                    sentToTabs.push({ tabId, msg });
                }
            }
        },
        importScripts(...files) {
            for (const file of files) {
                const code = fs.readFileSync(path.join(EXT_ROOT, file), "utf8");
                vm.runInContext(code, context, { filename: file });
            }
        }
    };

    const context = vm.createContext(sandbox);
    const bgCode = fs.readFileSync(path.join(EXT_ROOT, "background.js"), "utf8");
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
        indexedDBFactory,
        sentToTabs,
        setNow(ms) { now = ms; },
        advance(ms) { now += ms; },
        sendTabMessage,
        sendDashboardMessage,
        async getVaultTasks() {
            await context.initTaskVault();
            return context.getAllTasks();
        },
        async getVaultTask(taskId) {
            await context.initTaskVault();
            return context.getTask(taskId);
        }
    };
}

describe("End-to-End Integration: Backend (PostgreSQL) <-> Dashboard <-> Chrome Extension", () => {
    let db;
    let app;
    let server;
    let backendUrl;
    let mockGeminiService;

    beforeEach(async () => {
        db = await createTestDatabase();
        await db.migrate();

        mockGeminiService = {
            isConfigured: () => true,
            getModel: () => "gemini-3.5-flash-lite",
            generateMicroTasks: vi.fn(async (ctx) => [
                {
                    task_type: "concept_recall",
                    difficulty: "easy",
                    estimated_duration_sec: 15,
                    prompt: `[${ctx.targetDomain}] What is the zero value of an uninitialised bool in Go?`,
                    code_snippet: null,
                    options: null,
                    expected_answer: "false",
                    accepted_answers: ["boolean false"],
                    evaluation_criteria: "Must state false.",
                    explanation: "In Go, uninitialised booleans default to false.",
                    reflection_prompt: null,
                    target_workspace_uri: "vscode://",
                    target_domain: ctx.targetDomain,
                    skill_tier: "Week_1_Recall_beginner",
                    learning_objective: ctx.learningObjective,
                    shaping_week: 1,
                    source: "gemini"
                },
                {
                    task_type: "multiple_choice",
                    difficulty: "easy",
                    estimated_duration_sec: 15,
                    prompt: `[${ctx.targetDomain}] Which built-in function returns the length of a slice?`,
                    code_snippet: "nums := []int{1, 2, 3}",
                    options: ["size()", "len()", "count()", "cap()"],
                    expected_answer: "len()",
                    accepted_answers: [],
                    evaluation_criteria: null,
                    explanation: "len() returns the number of elements in a slice.",
                    reflection_prompt: null,
                    target_workspace_uri: "vscode://",
                    target_domain: ctx.targetDomain,
                    skill_tier: "Week_1_Recall_beginner",
                    learning_objective: ctx.learningObjective,
                    shaping_week: 1,
                    source: "gemini"
                }
            ]),
            evaluateAnswer: vi.fn(async ({ submittedAnswer }) => ({
                isCorrect: submittedAnswer.toLowerCase().includes("logarithmic") || submittedAnswer.toLowerCase().includes("bounds"),
                confidence: 0.92,
                feedback: "Evaluated semantically by Gemini."
            }))
        };

        const taskGenerationService = createTaskGenerationService({
            geminiService: mockGeminiService,
            autoReplenish: false
        });

        app = createApp({
            db,
            env: {
                NODE_ENV: "test",
                CORS_ORIGINS: ["http://localhost:5173"],
                TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex")
            },
            services: {
                geminiService: mockGeminiService,
                taskGenerationService
            }
        });

        await new Promise((resolve) => {
            server = app.listen(0, "127.0.0.1", () => {
                const { port } = server.address();
                backendUrl = `http://127.0.0.1:${port}`;
                resolve();
            });
        });
    });

    afterEach(async () => {
        if (server) {
            await new Promise((resolve) => server.close(resolve));
            server = null;
        }
        await db.close();
    });

    async function onboard(email, domain = "Go Programming") {
        const res = await request(app).post("/api/users/onboard").send({
            password: "Password123!",
            email,
            displayName: email.split("@")[0],
            targetDomain: domain,
            skillLevel: "beginner",
            learningObjective: `Learn ${domain}`,
            timezone: "Asia/Kuala_Lumpur"
        });
        expect(res.status).toBe(201);
        return res.body.user.userId;
    }

    function bearerFor(uid, scope = "dashboard") {
        return `Bearer ${app.locals.authTokenService.issueAccessToken({ userId: uid, scope }).token}`;
    }

    function extTokenFor(uid) {
        return app.locals.authTokenService.issueAccessToken({ userId: uid, scope: "extension" }).token;
    }

    it("Tests A, B, C, D & Account Switching: central PostgreSQL inventory, extension completion & dismissal, dashboard sync, and zero demo-task leakage", async () => {
        const userA = await onboard("sam-a@example.com", "Go Programming");
        const userB = await onboard("student-b@sunway.edu.my", "Python Programming");

        // Disable automatic background replenishment inside this test after initial explicit generation
        // so task counts stay completely deterministic.
        const genA = await request(app)
            .post("/api/tasks/generate")
            .set("Authorization", bearerFor(userA))
            .send({ count: 2, force: true });
        expect(genA.status).toBe(200);
        expect(genA.body.generatedCount).toBe(2);
        const [task1, task2] = genA.body.tasks;

        // Also add a 3rd task for Dashboard completion test (Test D)
        const extraRows = await insertMicroTasks(db, userA, [
            {
                target_domain: "Go Programming",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "code_reading",
                prompt_text: "What does `cap(make([]int, 2, 5))` evaluate to?",
                expected_answer: "5",
                est_duration_sec: 15,
                explanation: "The third argument to make() sets slice capacity."
            }
        ]);
        const task3Id = extraRows[0].task_id;

        const taskById = new Map([
            [task1.task_id, { answer: "  FALSE! ", explanationFragment: "default to false" }],
            [task2.task_id, { answer: "len()", explanationFragment: "len()" }],
            [task3Id, { answer: "5", explanationFragment: "slice capacity" }]
        ]);
        const allUserATaskIds = Array.from(taskById.keys());

        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T01:00:00.000Z")
        });

        // --- TEST A: Task inventory consistency ---
        const connectRes = await sw.sendDashboardMessage({
            type: "CONFIGURE_SYNC",
            backendUrl,
            userId: userA,
            authToken: extTokenFor(userA)
        });
        expect(connectRes.ok).toBe(true);
        expect(connectRes.syncResult.status).toBe("synced");

        const vaultTasks = await sw.getVaultTasks();
        const backendVaultIds = vaultTasks.filter((t) => t.source === "backend").map((t) => t.task_id);
        expect(backendVaultIds).toEqual(expect.arrayContaining(allUserATaskIds));

        // --- TEST B: Extension completion -> PostgreSQL + IndexedDB + Dashboard ---
        const d1 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        expect(d1.hardBlock).toBe(false);
        expect(allUserATaskIds).toContain(d1.task.task_id);
        expect(d1.task.task_id).not.toMatch(/^fallback_/);
        expect("expected_answer" in d1.task).toBe(false);

        const completedInExtId = d1.task.task_id;
        const evalRes = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d1.sessionId,
            taskId: completedInExtId,
            submittedAnswer: taskById.get(completedInExtId).answer,
            feedType: "YOUTUBE_SHORTS"
        }, 1);
        expect(evalRes.isCorrect).toBe(true);
        expect(evalRes.explanation).toContain(taskById.get(completedInExtId).explanationFragment);
        expect((await sw.getVaultTask(completedInExtId)).cache_status).toBe("completed");

        // Verify PostgreSQL & Dashboard APIs reflect completion immediately
        const availAfterComplete = await request(app).get("/api/tasks/available").set("Authorization", bearerFor(userA));
        expect(availAfterComplete.body.tasks.some((t) => t.task_id === completedInExtId)).toBe(false);
        const histCompleted = await request(app)
            .get("/api/tasks/history")
            .query({ status: "completed" })
            .set("Authorization", bearerFor(userA));
        expect(histCompleted.body.tasks.some((t) => t.task_id === completedInExtId)).toBe(true);

        // --- TEST C: Extension dismissal -> PostgreSQL + IndexedDB + Dashboard ---
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);
        const d2 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
        expect(allUserATaskIds).toContain(d2.task.task_id);
        expect(d2.task.task_id).not.toBe(completedInExtId);

        const dismissedInExtId = d2.task.task_id;
        const dismissRes = await sw.sendTabMessage({
            type: "TASK_DISMISSED",
            sessionId: d2.sessionId,
            taskId: dismissedInExtId
        }, 1);
        expect(dismissRes.accepted).toBe(true);
        expect(dismissRes.syncedToBackend).toBe(true);
        expect((await sw.getVaultTask(dismissedInExtId)).cache_status).toBe("dismissed");

        const histDismissed = await request(app)
            .get("/api/tasks/history")
            .query({ status: "dismissed" })
            .set("Authorization", bearerFor(userA));
        expect(histDismissed.body.tasks.some((t) => t.task_id === dismissedInExtId)).toBe(true);

        // --- TEST D: Dashboard completion -> reconciled in extension so never presented ---
        const dashboardCompletedId = allUserATaskIds.find(
            (id) => id !== completedInExtId && id !== dismissedInExtId
        );
        const dashEval = await request(app)
            .post(`/api/tasks/${dashboardCompletedId}/evaluate`)
            .set("Authorization", bearerFor(userA))
            .send({ submittedAnswer: taskById.get(dashboardCompletedId).answer, source: "dashboard" });
        expect(dashEval.status).toBe(200);
        expect(dashEval.body.isCorrect).toBe(true);

        // Reconcile via background sync (works even without direct bridge message)
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        expect((await sw.getVaultTask(dashboardCompletedId)).cache_status).toBe("completed");

        // --- Account switch isolation: User B must NEVER see User A's tasks or demo tasks ---
        mockGeminiService.generateMicroTasks.mockResolvedValueOnce([]);
        const switchRes = await sw.sendDashboardMessage({
            type: "CONFIGURE_SYNC",
            backendUrl,
            userId: userB,
            authToken: extTokenFor(userB)
        });
        expect(switchRes.ok).toBe(true);
        expect(switchRes.accountChanged).toBe(true);

        const userBVault = await sw.getVaultTasks();
        expect(userBVault.filter((t) => t.source === "backend")).toHaveLength(0);

        // Connected User B with 0 backend tasks MUST NOT be shown hardcoded JS demo task fallback_js_001!
        const userBFeed = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 2);
        expect(userBFeed.task).toBeNull();
    });

    it("Tests E, F & G: hard-block enforcement, all 7 exercise types end-to-end, offline dismissal queue, SW restart, and recovery", async () => {
        const userId = await onboard("full-e2e@sunway.edu.my", "JavaScript");
        mockGeminiService.generateMicroTasks.mockResolvedValue([]);

        // Insert Allocated (12:40–13:10 MYT = 04:40–05:10Z) & Unallocated (13:10–14:00 MYT = 05:10–06:00Z)
        await db.query(
            `INSERT INTO calendar_blocks (user_id, start_time, end_time, slot_type, buffer_applied)
             VALUES ($1, '2026-12-23T04:40:00Z', '2026-12-23T05:10:00Z', 'Allocated', TRUE),
                    ($1, '2026-12-23T05:10:00Z', '2026-12-23T06:00:00Z', 'Unallocated', FALSE)`,
            [userId]
        );

        // Insert all 7 supported exercise types in PostgreSQL (Test F)
        const allSeven = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "multiple_choice",
                prompt_text: "MCQ: Which returns a new array?",
                options: ["forEach", "map", "push", "pop"],
                expected_answer: "map",
                est_duration_sec: 15,
                explanation: "map creates a new array."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "concept_recall",
                prompt_text: "Recall: Constant declaration keyword?",
                expected_answer: "const",
                accepted_answers: ["const keyword"],
                est_duration_sec: 15,
                explanation: "const declares a constant binding."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_2_Analysis_beginner",
                task_type: "code_reading",
                prompt_text: "Reading: What does [1,2].length evaluate to?",
                code_snippet: "[1, 2].length",
                expected_answer: "2",
                est_duration_sec: 30,
                explanation: "The array has 2 elements."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_2_Analysis_beginner",
                task_type: "output_prediction",
                prompt_text: "Output: Predict stdout.",
                code_snippet: "console.log(1);\nconsole.log(2);",
                expected_answer: "1\n2",
                est_duration_sec: 30,
                explanation: "Prints 1 then 2."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_3_Construction_beginner",
                task_type: "fill_in_blank",
                prompt_text: "Fill: Complete the condition.",
                code_snippet: "for (let i = 0; ____; i++) {}",
                expected_answer: "i < arr.length",
                est_duration_sec: 45,
                explanation: "Prevents out-of-bounds access."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_4_Synthesis_beginner",
                task_type: "bug_fix",
                prompt_text: "Bug: Fix the off-by-one loop.",
                code_snippet: "for (let i = 0; i <= arr.length; i++) {}",
                expected_answer: "for (let i = 0; i < arr.length; i++) {}",
                est_duration_sec: 60,
                explanation: "Replace <= with <."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_4_Synthesis_beginner",
                task_type: "logic_exercise",
                prompt_text: "Logic: Binary search complexity?",
                expected_answer: "O(log n)",
                accepted_answers: ["logarithmic"],
                est_duration_sec: 45,
                explanation: "Halves search space each step."
            }
        ]);

        const offlineRef = { offline: false };
        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T04:50:00.000Z"), // 12:50 PM MYT (INSIDE Allocated block!)
            isOfflineRef: offlineRef
        });

        // Connect extension -> syncs both tasks and schedule
        await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });

        // --- TEST E: Hard-block during Allocated commitment (12:50 PM MYT) ---
        const hbDecision = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
        expect(hbDecision.hardBlock).toBe(true);
        expect(hbDecision.enforcementMode).toBe("hard_block");
        expect(hbDecision.commitment.timeRangeLabel).toBe("12:40 PM – 1:10 PM");
        expect(hbDecision.task).toBeNull();

        // Confirm Unallocated learning window (1:20 PM MYT = 05:20Z) shows normal micro-task
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.setNow(Date.parse("2026-12-23T05:20:00.000Z"));
        const unallocDecision = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
        expect(unallocDecision.hardBlock).toBe(false);
        expect(unallocDecision.scheduleState).toBe("unallocated");
        expect(unallocDecision.task).not.toBeNull();

        // --- TEST F: Evaluate all 7 exercise types via the real backend API ---
        const answersByType = {
            multiple_choice: "map",
            concept_recall: "CONST!",
            code_reading: "2",
            output_prediction: "1  \r\n2 ",
            fill_in_blank: "i<arr.length",
            bug_fix: "for (let i=0; i<arr.length; i++) {}",
            logic_exercise: "o(log(n))"
        };

        // Complete ALL 7 exercise types cleanly via real backend evaluation
        for (const row of allSeven) {
            const res = await request(app)
                .post(`/api/tasks/${row.task_id}/evaluate`)
                .set("Authorization", bearerFor(userId))
                .send({ submittedAnswer: answersByType[row.task_type], source: "extension" });
            expect(res.status).toBe(200);
            expect(res.body.isCorrect).toBe(true);
        }

        // Insert a dedicated 8th task for offline dismissal + SW restart recovery (Test G)
        const [offlineRow] = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "concept_recall",
                prompt_text: "Offline test: What operator checks strict equality in JS?",
                expected_answer: "===",
                est_duration_sec: 15,
                explanation: "=== checks value and type without coercion."
            }
        ]);
        const offlineTaskId = offlineRow.task_id;

        // Sync extension so IndexedDB reconciles all 7 completed tasks and caches offlineTaskId
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        for (const row of allSeven) {
            expect((await sw.getVaultTask(row.task_id)).cache_status).toBe("completed");
        }
        expect((await sw.getVaultTask(offlineTaskId)).cache_status).toBe("available");

        // --- TEST G: Offline dismissal, Service Worker restart, and reconnect recovery ---
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000); // 1:35 PM MYT
        offlineRef.offline = true; // Disconnect network!

        const offlineDecision = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 2);
        expect(offlineDecision.hardBlock).toBe(false);
        expect(offlineDecision.task.task_id).toBe(offlineTaskId);

        const offlineDismiss = await sw.sendTabMessage({
            type: "TASK_DISMISSED",
            sessionId: offlineDecision.sessionId,
            taskId: offlineTaskId
        }, 2);
        expect(offlineDismiss.accepted).toBe(true);
        expect(offlineDismiss.syncedToBackend).toBe(false);
        expect(offlineDismiss.pendingSync).toBe(true);
        expect((await sw.getVaultTask(offlineTaskId)).cache_status).toBe("dismissed");
        expect(sw.storageData.pendingSyncActions).toHaveLength(1);

        // Simulate Manifest V3 Service Worker termination & restart (brand-new VM, same storage & IndexedDB)
        const swRestarted = createRealExtensionHarness({
            storageData: sw.storageData,
            indexedDBFactory: sw.indexedDBFactory,
            startTime: Date.parse("2026-12-23T05:50:00.000Z"),
            isOfflineRef: offlineRef
        });

        // Restore connectivity -> sync flushes pending dismissal to PostgreSQL!
        offlineRef.offline = false;
        const recoverySync = await swRestarted.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        expect(recoverySync.ok).toBe(true);
        expect(swRestarted.storageData.pendingSyncActions).toHaveLength(0);

        // PostgreSQL now authoritatively records the offline dismissal!
        const dbTask = await db.query(`SELECT status FROM micro_tasks WHERE task_id = $1`, [offlineTaskId]);
        expect(dbTask.rows[0].status).toBe("dismissed");

        // Dismissed task is NEVER presented again
        const afterRecovery = await swRestarted.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 3);
        expect(afterRecovery.task).toBeNull();
    });

    it("WP3 Batch 1 Task Completion Router: retry tracking, bypass tracking, duplicate prevention, and Week 1-4 post-task routing", async () => {
        const userId = await onboard("router-w1-4@sunway.edu.my", "JavaScript");
        mockGeminiService.generateMicroTasks.mockResolvedValue([]);

        const tasks = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "multiple_choice",
                prompt_text: "W1 MCQ: Strict equality operator?",
                options: ["==", "===", "=", "!="],
                expected_answer: "===",
                est_duration_sec: 15,
                explanation: "=== checks both value and type."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_2_Analysis_beginner",
                task_type: "fill_in_blank",
                prompt_text: "W2 Fill: Declare a constant.",
                code_snippet: "____ PI = 3.14;",
                expected_answer: "const",
                accepted_answers: ["const "],
                est_duration_sec: 30,
                explanation: "const binds an immutable reference."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_3_Construction_beginner",
                task_type: "concept_recall",
                prompt_text: "W3 Recall: Keyword to pause async function?",
                expected_answer: "await",
                est_duration_sec: 45,
                explanation: "await suspends execution until the Promise settles."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_4_Synthesis_beginner",
                task_type: "logic_exercise",
                prompt_text: "W4 Logic: Array index lookup complexity?",
                expected_answer: "O(1)",
                est_duration_sec: 60,
                explanation: "Arrays support constant-time random access."
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "concept_recall",
                prompt_text: "Bypassed task: What is typeof null?",
                expected_answer: "object",
                est_duration_sec: 15
            }
        ]);

        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T01:00:00.000Z")
        });
        await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });

        // 1. Incorrect answer retry + attempt_count tracking without completion
        const d1 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        const firstTaskId = d1.task.task_id;
        const wrongAns = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d1.sessionId,
            taskId: firstTaskId,
            submittedAnswer: "definitely_wrong_answer",
            feedType: "YOUTUBE_SHORTS"
        }, 1);
        expect(wrongAns.isCorrect).toBe(false);
        expect(wrongAns.attemptCount).toBe(1);
        expect((await sw.getVaultTask(firstTaskId)).cache_status).toBe("consumed");

        // Correct retry on Week 1 -> completes task, increments attempt_count=2, routes Week 1 post-task action
        const correctAnswerMap = new Map([
            [tasks[0].task_id, "==="],
            [tasks[1].task_id, "const"],
            [tasks[2].task_id, "await"],
            [tasks[3].task_id, "O(1)"],
            [tasks[4].task_id, "object"]
        ]);

        const w1Correct = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d1.sessionId,
            taskId: firstTaskId,
            submittedAnswer: correctAnswerMap.get(firstTaskId),
            feedType: "YOUTUBE_SHORTS"
        }, 1);
        expect(w1Correct.isCorrect).toBe(true);
        expect(w1Correct.attemptCount).toBe(2);
        expect(w1Correct.shapingWeek).toBe(1);

        const w1Post = await sw.sendTabMessage({
            type: "POST_TASK_ACTION",
            sessionId: d1.sessionId,
            taskId: firstTaskId,
            action: "open_vscode"
        }, 1);
        expect(w1Post.ok).toBe(true);
        expect(w1Post.action).toBe("open_vscode");

        // Duplicate resolution in same session is rejected
        const dupOutcome = await sw.sendTabMessage({
            type: "TASK_DISMISSED",
            sessionId: d1.sessionId,
            taskId: firstTaskId
        }, 1);
        expect(dupOutcome.accepted).toBe(false);

        // 2. Bypassed ("Skip for now") outcome in new session:
        //    - records exactly one 'bypassed' event (never 'dismissed' or 'completed')
        //    - keeps task 'available' in PostgreSQL and eligible in IndexedDB with cooldown
        //    - does not immediately repeat the skipped task when other eligible tasks exist
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);
        const d2 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
        const bypassedTaskId = d2.task.task_id;
        const bypassRes = await sw.sendTabMessage({
            type: "TASK_BYPASSED",
            sessionId: d2.sessionId,
            taskId: bypassedTaskId
        }, 1);
        expect(bypassRes.accepted).toBe(true);
        expect(bypassRes.outcome).toBe("bypassed");
        expect(bypassRes.syncedToBackend).toBe(true);

        const bypassedVaultRecord = await sw.getVaultTask(bypassedTaskId);
        expect(bypassedVaultRecord.cache_status).toBe("available");
        expect(typeof bypassedVaultRecord.skipped_at).toBe("number");

        const pgBypassedTask = await db.query(
            `SELECT status FROM micro_tasks WHERE task_id = $1`,
            [bypassedTaskId]
        );
        expect(pgBypassedTask.rows[0].status).toBe("available");

        const bypassEventsBeforeOffline = await db.query(
            `SELECT interaction_status FROM interception_events WHERE user_id = $1 AND task_id = $2`,
            [userId, bypassedTaskId]
        );
        expect(bypassEventsBeforeOffline.rows.map((r) => r.interaction_status)).toEqual(["bypassed"]);

        // 3. Week 3 written justification enforcement & persistence across reload
        await db.query(`UPDATE users SET current_shaping_week = 3 WHERE user_id = $1`, [userId]);
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);

        const d3 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 1);
        const w3TaskId = d3.task.task_id;
        expect(w3TaskId).not.toBe(bypassedTaskId);
        const w3Correct = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d3.sessionId,
            taskId: w3TaskId,
            submittedAnswer: correctAnswerMap.get(w3TaskId),
            feedType: "TIKTOK_FEED"
        }, 1);
        expect(w3Correct.isCorrect).toBe(true);
        expect(w3Correct.shapingWeek).toBe(3);

        // Reloading/re-entering before submitting Week 3 justification re-presents postTaskPending
        const w3Reload = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 1);
        expect(w3Reload.showIntervention).toBe(true);
        expect(w3Reload.postTaskPending).toBe(true);
        expect(w3Reload.shapingWeek).toBe(3);

        // Empty justification is rejected
        const w3Empty = await sw.sendTabMessage({
            type: "POST_TASK_ACTION",
            sessionId: d3.sessionId,
            taskId: w3TaskId,
            action: "continue_browsing",
            justificationText: "   "
        }, 1);
        expect(w3Empty.ok).toBe(false);
        expect(w3Empty.code).toBe("JUSTIFICATION_REQUIRED");

        // Valid written justification succeeds and persists in PostgreSQL
        const w3Valid = await sw.sendTabMessage({
            type: "POST_TASK_ACTION",
            sessionId: d3.sessionId,
            taskId: w3TaskId,
            action: "continue_browsing",
            justificationText: "Looking up a Go documentation example before opening VS Code."
        }, 1);
        expect(w3Valid.ok).toBe(true);

        const w3DbEvent = await db.query(
            `SELECT post_task_action, justification_text, shaping_week
             FROM interception_events
             WHERE user_id = $1 AND task_id = $2 AND interaction_status = 'completed'`,
            [userId, w3TaskId]
        );
        expect(w3DbEvent.rows[0].post_task_action).toBe("continue_browsing");
        expect(w3DbEvent.rows[0].justification_text).toBe(
            "Looking up a Go documentation example before opening VS Code."
        );
        expect(w3DbEvent.rows[0].shaping_week).toBe(3);

        // 4. Week 4 workspace handoff routing
        await db.query(`UPDATE users SET current_shaping_week = 4 WHERE user_id = $1`, [userId]);
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);

        const d4 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "REDDIT_FEED" }, 1);
        const w4TaskId = d4.task.task_id;
        const w4Correct = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d4.sessionId,
            taskId: w4TaskId,
            submittedAnswer: correctAnswerMap.get(w4TaskId),
            feedType: "REDDIT_FEED"
        }, 1);
        expect(w4Correct.isCorrect).toBe(true);
        expect(w4Correct.shapingWeek).toBe(4);
        expect(w4Correct.workspaceTransitionMode).toBe("workspace_handoff");

        const w4Post = await sw.sendTabMessage({
            type: "POST_TASK_ACTION",
            sessionId: d4.sessionId,
            taskId: w4TaskId,
            action: "workspace_handoff"
        }, 1);
        expect(w4Post.ok).toBe(true);
        expect(w4Post.workspaceUri).toBe("vscode://");

        // 5. Analytics consistency: 3 completed, 1 bypassed, 4 interventions, 3 completed after intervention
        const analytics = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", bearerFor(userId));
        expect(analytics.status).toBe(200);
        expect(analytics.body.overall.tasksCompleted).toBe(3);
        expect(analytics.body.overall.interventions).toBe(4);
        expect(analytics.body.overall.interventionsCompleted).toBe(3);
        expect(analytics.body.interventions.bypassed).toBe(1);
    });

    it("WP3 Batch 2 Centralised Behavioural Progression: authoritative backend sync, task generation consistency, reflection thresholds, and no accidental advancement", async () => {
        const userId = await onboard("progression-batch2@sunway.edu.my", "JavaScript");

        // Verify Week 1 -> multiple_choice, 15s, reflection disabled
        const statusW1 = await request(app).get("/api/tasks/status").set("Authorization", bearerFor(userId));
        expect(statusW1.status).toBe(200);
        expect(statusW1.body.shapingWeek).toBe(1);
        expect(statusW1.body.shapingWeekProfile.reflection).toEqual({
            enabled: false,
            thresholdMin: null,
            thresholdMs: null,
            requireTaskPivot: false,
            mode: "disabled"
        });

        await request(app)
            .post("/api/tasks/generate")
            .set("Authorization", bearerFor(userId))
            .send({ force: true });
        expect(mockGeminiService.generateMicroTasks).toHaveBeenLastCalledWith(
            expect.objectContaining({
                shapingWeek: 1,
                taskType: "multiple_choice",
                durationSec: 15
            })
        );

        // Connect extension with stale cached week (e.g. Week 4) -> sync must overwrite with backend Week 1
        const sw = createRealExtensionHarness({
            storageData: {
                syncConfig: {
                    backendUrl,
                    userId,
                    shapingWeek: 4
                }
            },
            startTime: Date.parse("2026-12-23T01:00:00.000Z")
        });

        const connectRes = await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });
        expect(connectRes.ok).toBe(true);
        expect(connectRes.shapingWeek).toBe(1);
        expect(connectRes.progression.reflection.enabled).toBe(false);
        expect(connectRes.progression.postTaskRouting.requireWrittenJustification).toBe(false);

        // Complete a task + reload feed -> shapingWeek must NOT advance accidentally (stays Week 1)
        const d1 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        expect(d1.shapingWeek).toBe(1);
        expect(d1.progression.defaultDurationSec).toBe(15);

        await request(app)
            .post(`/api/tasks/${d1.task.task_id}/evaluate`)
            .set("Authorization", bearerFor(userId))
            .send({ submittedAnswer: "len()", source: "extension" });
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);
        const userAfterCompletion = await request(app).get("/api/users/me").set("Authorization", bearerFor(userId));
        expect(userAfterCompletion.body.user.currentShapingWeek).toBe(1);

        // Advance user explicitly to Week 2 -> 30s code_reading & 15 min reflection
        await db.query(`UPDATE users SET current_shaping_week = 2 WHERE user_id = $1`, [userId]);
        await request(app).post("/api/tasks/generate").set("Authorization", bearerFor(userId)).send({ force: true });
        expect(mockGeminiService.generateMicroTasks).toHaveBeenLastCalledWith(
            expect.objectContaining({
                shapingWeek: 2,
                taskType: "code_reading",
                durationSec: 30
            })
        );
        const syncW2 = await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        expect(syncW2.syncResult.status).toBe("synced");
        const d2 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
        expect(d2.shapingWeek).toBe(2);
        expect(d2.progression.reflection).toMatchObject({ enabled: true, thresholdMin: 15, requireTaskPivot: false });

        // Advance user explicitly to Week 3 -> 45s fill_in_blank, 10 min reflection, written justification
        await db.query(`UPDATE users SET current_shaping_week = 3 WHERE user_id = $1`, [userId]);
        await request(app).post("/api/tasks/generate").set("Authorization", bearerFor(userId)).send({ force: true });
        expect(mockGeminiService.generateMicroTasks).toHaveBeenLastCalledWith(
            expect.objectContaining({
                shapingWeek: 3,
                taskType: "fill_in_blank",
                durationSec: 45
            })
        );
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);
        const d3 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 1);
        expect(d3.shapingWeek).toBe(3);
        expect(d3.progression.reflection).toMatchObject({ enabled: true, thresholdMin: 10, requireTaskPivot: false });
        expect(d3.progression.postTaskRouting.requireWrittenJustification).toBe(true);

        // Advance user explicitly to Week 4 -> 60s bug_fix, 10 min reflection + task pivot, workspace handoff
        await db.query(`UPDATE users SET current_shaping_week = 4 WHERE user_id = $1`, [userId]);
        await request(app).post("/api/tasks/generate").set("Authorization", bearerFor(userId)).send({ force: true });
        expect(mockGeminiService.generateMicroTasks).toHaveBeenLastCalledWith(
            expect.objectContaining({
                shapingWeek: 4,
                taskType: "bug_fix",
                durationSec: 60
            })
        );
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);
        const d4 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "REDDIT_FEED" }, 1);
        expect(d4.shapingWeek).toBe(4);
        expect(d4.progression.reflection).toMatchObject({ enabled: true, thresholdMin: 10, requireTaskPivot: true });
        expect(d4.progression.postTaskRouting.primaryAction).toBe("workspace_handoff");
        expect(d4.progression.postTaskRouting.handoffToWorkspace).toBe(true);
    });

    it("WP3 Batch 3 Scroll Reflection Monitor: Week 2 (15m) & Week 4 (10m + required task pivot), persistence, offline retry, and zero analytics pollution", async () => {
        const userId = await onboard("reflection-b3@sunway.edu.my", "JavaScript");
        mockGeminiService.generateMicroTasks.mockResolvedValue([]);

        const tasks = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_2_Analysis_beginner",
                task_type: "code_reading",
                prompt_text: "W2 initial task",
                expected_answer: "2",
                est_duration_sec: 30
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_4_Synthesis_beginner",
                task_type: "bug_fix",
                prompt_text: "W4 pivot target task",
                expected_answer: "const x = 1;",
                est_duration_sec: 60
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_4_Synthesis_beginner",
                task_type: "logic_exercise",
                prompt_text: "W4 initial task",
                expected_answer: "O(n)",
                est_duration_sec: 60
            }
        ]);

        const answerById = new Map([
            [tasks[0].task_id, "2"],
            [tasks[1].task_id, "const x = 1;"],
            [tasks[2].task_id, "O(n)"]
        ]);

        const offlineRef = { offline: false };
        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T01:00:00.000Z"),
            isOfflineRef: offlineRef
        });

        // Start in Week 2 -> 15 min threshold, intentional browsing allowed
        await db.query(`UPDATE users SET current_shaping_week = 2 WHERE user_id = $1`, [userId]);
        await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });

        const d1 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        const eval1 = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d1.sessionId,
            taskId: d1.task.task_id,
            submittedAnswer: answerById.get(d1.task.task_id),
            feedType: "YOUTUBE_SHORTS"
        }, 1);
        expect(eval1.isCorrect).toBe(true);
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });

        // Advance 15 minutes in 30s heartbeats -> triggers reflection exactly once at 15 min
        let w2Prompt = null;
        for (let i = 0; i < 30; i += 1) {
            sw.advance(30_000);
            const hb = await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "YOUTUBE_SHORTS" }, 1);
            if (hb.reflectionDecision?.showReflection) {
                expect(w2Prompt).toBeNull();
                w2Prompt = hb.reflectionDecision;
            }
        }
        expect(w2Prompt).not.toBeNull();
        expect(w2Prompt.shapingWeek).toBe(2);
        expect(w2Prompt.requireTaskPivot).toBe(false);
        expect(w2Prompt.continuousMs).toBe(15 * 60 * 1000);

        // Respond while OFFLINE to verify pendingSyncActions retry without duplicates!
        offlineRef.offline = true;
        const w2Resp = await sw.sendTabMessage({
            type: "REFLECTION_RESPONSE",
            reflectionId: w2Prompt.reflectionId,
            feedType: "YOUTUBE_SHORTS",
            choice: "intentional_browsing"
        }, 1);
        expect(w2Resp.ok).toBe(true);
        expect(w2Resp.pendingSync).toBe(true);

        // Reconnect and flush -> PostgreSQL persists responseChoice cleanly (1 row, no duplicate)
        offlineRef.offline = false;
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        const refEventsAfterW2 = await request(app)
            .get("/api/telemetry/reflections")
            .set("Authorization", bearerFor(userId));
        expect(refEventsAfterW2.status).toBe(200);
        expect(refEventsAfterW2.body.events).toHaveLength(1);
        expect(refEventsAfterW2.body.events[0]).toMatchObject({
            reflection_id: w2Prompt.reflectionId,
            shaping_week: 2,
            target_feed: "YOUTUBE_SHORTS",
            response_choice: "intentional_browsing"
        });

        // Switch to Week 4 (10 min threshold + requireTaskPivot: true)
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        await db.query(`UPDATE users SET current_shaping_week = 4 WHERE user_id = $1`, [userId]);
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        sw.advance(15 * 60 * 1000);

        const d4 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 2);
        const eval4 = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d4.sessionId,
            taskId: d4.task.task_id,
            submittedAnswer: answerById.get(d4.task.task_id),
            feedType: "TIKTOK_FEED"
        }, 2);
        expect(eval4.isCorrect).toBe(true);
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });

        let w4Prompt = null;
        for (let i = 0; i < 20; i += 1) {
            sw.advance(30_000);
            const hb = await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "TIKTOK_FEED" }, 2);
            if (hb.reflectionDecision?.showReflection) {
                w4Prompt = hb.reflectionDecision;
            }
        }
        expect(w4Prompt).not.toBeNull();
        expect(w4Prompt.shapingWeek).toBe(4);
        expect(w4Prompt.requireTaskPivot).toBe(true);
        expect(w4Prompt.continuousMs).toBe(10 * 60 * 1000);

        // Week 4 rejects passive intentional_browsing
        const w4Rejected = await sw.sendTabMessage({
            type: "REFLECTION_RESPONSE",
            reflectionId: w4Prompt.reflectionId,
            feedType: "TIKTOK_FEED",
            choice: "intentional_browsing"
        }, 2);
        expect(w4Rejected.ok).toBe(false);
        expect(w4Rejected.code).toBe("WEEK4_TASK_PIVOT_REQUIRED");

        // Week 4 accepts task_pivot and delivers the remaining productive micro-task
        const w4Pivot = await sw.sendTabMessage({
            type: "REFLECTION_RESPONSE",
            reflectionId: w4Prompt.reflectionId,
            feedType: "TIKTOK_FEED",
            choice: "task_pivot"
        }, 2);
        expect(w4Pivot.ok).toBe(true);
        expect(w4Pivot.showTaskOverlay).toBe(true);
        expect(w4Pivot.task).not.toBeNull();

        // Analytics must NOT count reflection events as completed micro-tasks or interventions
        const analytics = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", bearerFor(userId));
        expect(analytics.status).toBe(200);
        expect(analytics.body.overall.tasksCompleted).toBe(2);
        expect(analytics.body.overall.interventions).toBe(2);
    });

    it("WP3 Batch 4 VS Code Workspace Handoff: configurable destination, invalid URI guard, honest outcomes, and idempotent offline telemetry", async () => {
        const userId = await onboard("vscode-handoff@sunway.edu.my", "Go Programming");
        mockGeminiService.generateMicroTasks.mockResolvedValue([]);

        // Configure user workspace folder via Profile API
        const profileUpdate = await request(app)
            .put("/api/users/me")
            .set("Authorization", bearerFor(userId))
            .send({ preferredWorkspaceUri: "D:\\Projects\\go-practice" });
        expect(profileUpdate.status).toBe(200);
        expect(profileUpdate.body.user.preferredWorkspaceUri).toBe("D:\\Projects\\go-practice");

        const [task] = await insertMicroTasks(db, userId, [
            {
                target_domain: "Go Programming",
                skill_tier: "Week_4_Synthesis_beginner",
                task_type: "bug_fix",
                prompt_text: "Fix slice bounds check",
                expected_answer: "if i < len(s)",
                est_duration_sec: 60
            }
        ]);

        const offlineRef = { offline: false };
        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T01:00:00.000Z"),
            isOfflineRef: offlineRef
        });
        await db.query(`UPDATE users SET current_shaping_week = 4 WHERE user_id = $1`, [userId]);
        await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });

        const entry = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        expect(entry.preferredWorkspaceUri).toBe("D:\\Projects\\go-practice");

        const evalRes = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: entry.sessionId,
            taskId: task.task_id,
            submittedAnswer: "if i < len(s)",
            feedType: "YOUTUBE_SHORTS"
        }, 1);
        expect(evalRes.isCorrect).toBe(true);
        expect(evalRes.targetWorkspaceUri).toBe("D:\\Projects\\go-practice");

        // 1. Valid launch lifecycle: initiated -> apparently_opened -> returned_to_browser on same launchId
        const launchId = "launch-e2e-1";
        const initRes = await sw.sendTabMessage({
            type: "WORKSPACE_LAUNCH_EVENT",
            launchId,
            taskId: task.task_id,
            sessionId: entry.sessionId,
            shapingWeek: 4,
            targetFeed: "YOUTUBE_SHORTS",
            launchOutcome: "initiated",
            initiatedAt: "2026-12-23T01:01:00.000Z"
        }, 1);
        expect(initRes.validUri).toBe(true);
        expect(initRes.workspaceUri).toBe("vscode://file/D:/Projects/go-practice");
        expect(initRes.syncedToBackend).toBe(true);

        await sw.sendTabMessage({
            type: "WORKSPACE_LAUNCH_EVENT",
            launchId,
            taskId: task.task_id,
            sessionId: entry.sessionId,
            shapingWeek: 4,
            launchOutcome: "apparently_opened",
            resolvedAt: "2026-12-23T01:01:01.000Z"
        }, 1);

        // 2. Offline return_to_browser + outcome_unknown -> queued & flushed without duplicates or fake T3 sessions
        offlineRef.offline = true;
        const offlineReturn = await sw.sendTabMessage({
            type: "WORKSPACE_LAUNCH_EVENT",
            launchId,
            taskId: task.task_id,
            sessionId: entry.sessionId,
            shapingWeek: 4,
            launchOutcome: "returned_to_browser",
            returnedAt: "2026-12-23T01:05:00.000Z"
        }, 1);
        expect(offlineReturn.pendingSync).toBe(true);

        const timeoutRes = await sw.sendTabMessage({
            type: "WORKSPACE_LAUNCH_EVENT",
            launchId: "launch-timeout-2",
            shapingWeek: 4,
            launchOutcome: "outcome_unknown",
            failureReason: "no_focus_change_observed"
        }, 1);
        expect(timeoutRes.pendingSync).toBe(true);

        offlineRef.offline = false;
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });

        // 3. Invalid URI check -> rejected as failed without launching
        const invalidRes = await sw.sendTabMessage({
            type: "WORKSPACE_LAUNCH_EVENT",
            launchId: "launch-invalid-3",
            shapingWeek: 4,
            workspaceUri: "javascript:alert(1)",
            launchOutcome: "initiated"
        }, 1);
        expect(invalidRes.validUri).toBe(false);
        expect(invalidRes.launchOutcome).toBe("failed");

        const wsEventsRes = await request(app)
            .get("/api/telemetry/workspace-launches")
            .set("Authorization", bearerFor(userId));
        expect(wsEventsRes.status).toBe(200);
        expect(wsEventsRes.body.events).toHaveLength(3);

        const byLaunchId = Object.fromEntries(
            wsEventsRes.body.events.map((e) => [e.launch_id, e])
        );
        expect(byLaunchId[launchId].launch_outcome).toBe("returned_to_browser");
        expect(byLaunchId[launchId].workspace_uri).toBe("vscode://file/D:/Projects/go-practice");
        expect(byLaunchId["launch-timeout-2"].launch_outcome).toBe("outcome_unknown");
        expect(byLaunchId["launch-invalid-3"].launch_outcome).toBe("failed");
        expect(byLaunchId["launch-invalid-3"].failure_reason).toBe("invalid_workspace_uri");

        // Must NEVER fabricate telemetry_sessions T3 duration from protocol launch attempts
        const sessionsRes = await db.query(
            `SELECT COUNT(*)::int AS count FROM telemetry_sessions WHERE user_id = $1`,
            [userId]
        );
        expect(sessionsRes.rows[0].count).toBe(0);
    });

    it("Skip for now offline queue syncs bypass event, keeps task available in PostgreSQL & IndexedDB, avoids immediate repeat, and allows later re-delivery", async () => {
        const userId = await onboard("skip-offline@sunway.edu.my", "JavaScript");
        mockGeminiService.generateMicroTasks.mockResolvedValue([]);
        const tasks = await insertMicroTasks(db, userId, [
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "concept_recall",
                prompt_text: "Skip Task A: what keyword declares a constant?",
                expected_answer: "const",
                est_duration_sec: 15
            },
            {
                target_domain: "JavaScript",
                skill_tier: "Week_1_Recall_beginner",
                task_type: "concept_recall",
                prompt_text: "Skip Task B: what operator checks strict equality?",
                expected_answer: "===",
                est_duration_sec: 15
            }
        ]);

        const offlineRef = { offline: false };
        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T02:00:00.000Z"),
            isOfflineRef: offlineRef
        });
        await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });

        // 1. Present first task and skip it while offline
        const d1 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        const skippedTaskId = d1.task.task_id;
        const otherTaskId = tasks.find((t) => t.task_id !== skippedTaskId).task_id;

        offlineRef.offline = true;
        const offlineBypass = await sw.sendTabMessage({
            type: "TASK_BYPASSED",
            sessionId: d1.sessionId,
            taskId: skippedTaskId
        }, 1);
        expect(offlineBypass.accepted).toBe(true);
        expect(offlineBypass.outcome).toBe("bypassed");
        expect(offlineBypass.syncedToBackend).toBe(false);
        expect(offlineBypass.pendingSync).toBe(true);
        expect((await sw.getVaultTask(skippedTaskId)).cache_status).toBe("available");

        // 2. Restore connectivity & sync: pending bypass flushes once, task stays available in PostgreSQL & IndexedDB
        offlineRef.offline = false;
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });

        const pgTask = await db.query(`SELECT status FROM micro_tasks WHERE task_id = $1`, [skippedTaskId]);
        expect(pgTask.rows[0].status).toBe("available");
        expect((await sw.getVaultTask(skippedTaskId)).cache_status).toBe("available");

        const events = await db.query(
            `SELECT interaction_status FROM interception_events WHERE user_id = $1 AND task_id = $2`,
            [userId, skippedTaskId]
        );
        expect(events.rows.map((r) => r.interaction_status)).toEqual(["bypassed"]);

        const analytics = await request(app).get("/api/telemetry/analytics").set("Authorization", bearerFor(userId));
        expect(analytics.status).toBe(200);
        expect(analytics.body.overall.tasksCompleted).toBe(0);
        expect(analytics.body.interventions.bypassed).toBe(1);
        expect(analytics.body.interventions.dismissed).toBe(0);

        // 3. Next intervention does not immediately repeat the skipped task; it picks the other eligible task
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(15 * 60 * 1000);
        const d2 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "INSTAGRAM_REELS" }, 1);
        expect(d2.task.task_id).toBe(otherTaskId);

        // Complete the second task so only the skipped task remains
        const completeOther = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d2.sessionId,
            taskId: otherTaskId,
            submittedAnswer: otherTaskId === tasks[0].task_id ? "const" : "===",
            feedType: "INSTAGRAM_REELS"
        }, 1);
        expect(completeOther.isCorrect).toBe(true);

        // 4. After cooldown, the previously skipped task can be presented again
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);
        sw.advance(20 * 60 * 1000);
        const d3 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "TIKTOK_FEED" }, 1);
        expect(d3.task.task_id).toBe(skippedTaskId);
    });

    it("WP3 Batch 5 End-to-End Telemetry Validation: T1, T2, T3, reflections, workspace launches, shaping week, offline sync, and analytics agreement", async () => {
        const userId = await onboard("wp3-batch5-e2e@sunway.edu.my", "Backend Development");
        mockGeminiService.generateMicroTasks.mockResolvedValue([]);
        await db.query(`UPDATE users SET current_shaping_week = 3 WHERE user_id = $1`, [userId]);

        const [task1, task2] = await insertMicroTasks(db, userId, [
            {
                target_domain: "Backend Development",
                skill_tier: "Week_3_Construction_beginner",
                task_type: "code_reading",
                prompt_text: "What HTTP status indicates Created?",
                expected_answer: "201",
                est_duration_sec: 60
            },
            {
                target_domain: "Backend Development",
                skill_tier: "Week_3_Construction_beginner",
                task_type: "concept_recall",
                prompt_text: "What header carries JSON media type?",
                expected_answer: "Content-Type",
                est_duration_sec: 45
            }
        ]);

        const offlineRef = { offline: false };
        const sw = createRealExtensionHarness({
            startTime: Date.parse("2026-12-23T04:00:00.000Z"),
            isOfflineRef: offlineRef
        });
        await sw.sendDashboardMessage({ type: "CONFIGURE_SYNC", backendUrl, userId, authToken: extTokenFor(userId) });

        // 1. T2 real attempt duration (45s elapsed even though est_duration_sec=60s) -> 0.75 min T2
        const d1 = await sw.sendTabMessage({ type: "FEED_ENTERED", feedType: "YOUTUBE_SHORTS" }, 1);
        expect(d1.shapingWeek).toBe(3);
        const activeTask = d1.task.task_id === task1.task_id ? task1 : task2;
        const expectedAnswer = activeTask.task_id === task1.task_id ? "201" : "Content-Type";

        sw.advance(45 * 1000);
        const eval1 = await sw.sendTabMessage({
            type: "SUBMIT_TASK_ANSWER",
            sessionId: d1.sessionId,
            taskId: activeTask.task_id,
            submittedAnswer: expectedAnswer,
            feedType: "YOUTUBE_SHORTS"
        }, 1);
        expect(eval1.isCorrect).toBe(true);
        expect(eval1.shapingWeek).toBe(3);

        // T1 stays paused until the Week 3 justification has been given.
        await sw.sendTabMessage({
            type: "POST_TASK_ACTION",
            sessionId: d1.sessionId,
            taskId: activeTask.task_id,
            action: "continue_browsing",
            justificationText: "Finishing one video before studying"
        }, 1);

        // 2. Offline T1 scrolling (2 minutes) + VS Code launch event -> queued & synced on reconnect
        offlineRef.offline = true;
        await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "YOUTUBE_SHORTS" }, 1);
        sw.advance(60 * 1000);
        await sw.sendTabMessage({ type: "FEED_HEARTBEAT", feedType: "YOUTUBE_SHORTS" }, 1);
        sw.advance(60 * 1000);
        await sw.sendTabMessage({ type: "FEED_EXITED" }, 1);

        await sw.sendTabMessage({
            type: "WORKSPACE_LAUNCH_EVENT",
            launchId: "b5-launch-1",
            taskId: activeTask.task_id,
            sessionId: d1.sessionId,
            shapingWeek: 3,
            targetFeed: "YOUTUBE_SHORTS",
            launchOutcome: "apparently_opened",
            initiatedAt: "2026-12-23T04:01:00.000Z",
            resolvedAt: "2026-12-23T04:01:01.000Z"
        }, 1);

        expect(sw.storageData.pendingSyncActions.some((a) => a.type === "TELEMETRY_SESSION")).toBe(true);
        offlineRef.offline = false;
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        expect(sw.storageData.pendingSyncActions).toHaveLength(0);

        // 3. T3 active VS Code coding time (1.25 min active after 2m idle cap in tracker.js)
        const { createT3ActivityTracker } = require("../../vscode-extension/tracker.js");
        const t3Tracker = createT3ActivityTracker({ idleThresholdMs: 120_000, minFlushMs: 6000 });
        const t0 = Date.parse("2026-12-23T04:10:00.000Z");
        t3Tracker.onActivity(t0);
        t3Tracker.onFocusChange(false, t0 + 75_000); // 1.25 min active, then unfocused 5m ignored
        t3Tracker.tick(t0 + 375_000);
        const t3Payload = t3Tracker.drainSession(t0 + 375_000, { force: true });
        expect(t3Payload.t3WorkspaceMin).toBe(1.25);

        const t3Res = await request(app)
            .post("/api/telemetry/sessions")
            .set("Authorization", bearerFor(userId))
            .send(t3Payload);
        expect(t3Res.status).toBe(201);

        // 4. Verify PostgreSQL telemetry_sessions + analytics endpoint exact math:
        //    T1 = 2.00 min, T2 = 0.75 min (real elapsed), T3 = 1.25 min => Practice Time = 2.00 min
        //    FSI = ((1.0*0.75 + 2.5*1.25) / (2.00 + 0.75 + 1.25)) * 100 = (3.875 / 4.0) * 100 = 96.9
        const pgSessions = await db.query(
            `SELECT t1_distraction_min, t2_educational_min, t3_workspace_min, wlr_flag
             FROM telemetry_sessions WHERE user_id = $1 ORDER BY created_at ASC`,
            [userId]
        );
        // 4 rows: 1 T2 session (0.75m), 2 T1 chunks (1.0m on 60s heartbeat + 1.0m on exit = 2.0m), 1 T3 session (1.25m)
        expect(pgSessions.rows).toHaveLength(4);

        const analytics = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", bearerFor(userId));
        expect(analytics.status).toBe(200);
        expect(analytics.body.engagement.t1DistractionMin).toBe(2);
        expect(analytics.body.engagement.t2EducationalMin).toBe(0.75);
        expect(analytics.body.engagement.t3WorkspaceMin).toBe(1.25);
        expect(analytics.body.overall.practiceTimeMin).toBe(2);
        // FSI = ((0.75 + 2.5*1.25) / (2.00 + 0.75 + 2.5*1.25)) * 100 = (3.875 / 5.875) * 100 = 66.0
        expect(analytics.body.overall.focusStaminaIndex).toBe(66);
        expect(analytics.body.overall.tasksCompleted).toBe(1);
        expect(analytics.body.overall.workspaceLaunches).toBe(1);
        expect(analytics.body.workspaceHandoffs.apparentlyOpened).toBe(1);

        // Second sync does not duplicate completed or session counts
        await sw.sendDashboardMessage({ type: "SYNC_TASKS_NOW" });
        const analyticsAfterResync = await request(app)
            .get("/api/telemetry/analytics")
            .set("Authorization", bearerFor(userId));
        expect(analyticsAfterResync.body.overall.practiceTimeMin).toBe(2);
        expect(analyticsAfterResync.body.overall.tasksCompleted).toBe(1);
        expect(task2.task_id).toBeTruthy();
    });
});
