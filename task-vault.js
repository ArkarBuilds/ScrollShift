// [Task Vault] WP1.3 Local Caching Vault — IndexedDB persistence for micro-tasks.
//
// Loaded by background.js with importScripts("task-vault.js"), so the database
// belongs to the extension's own origin (chrome-extension://<id>). That gives ONE
// shared task cache for YouTube, TikTok, Instagram and Reddit, instead of a
// separate database per website (which is what would happen in content.js).
//
// This file only stores and retrieves tasks. Session rules stay in
// session-manager.js, and message routing stays in background.js.
//
// Stored record = micro-task payload (Listing 3.1 field names) + local cache metadata:
// {
//   task_id, user_id, target_domain, skill_tier, task_type, prompt, code_snippet,
//   options, expected_answer, estimated_duration_sec, target_workspace_uri,   // payload
//   cache_status, source, cached_at, updated_at, consumed_at, resolved_at      // local only
// }

const TASK_VAULT_DB_NAME = "unified_self_control_vault";
const TASK_VAULT_DB_VERSION = 1;
const TASK_STORE_NAME = "micro_tasks";

// Local cache lifecycle of a task (not part of Listing 3.1 / WP2; never sent as a task payload).
const TASK_CACHE_STATUS = Object.freeze({
    AVAILABLE: "available",   // cached, not yet shown
    CONSUMED: "consumed",     // shown in a new intervention, not answered yet
    COMPLETED: "completed",   // answered correctly
    DISMISSED: "dismissed",   // closed without completing (never counted as completed)
    BYPASSED: "bypassed"      // user continued browsing without completing (never counted as completed)
});

const TASK_SOURCE = Object.freeze({
    SEED: "seed",             // bundled with the extension (works offline)
    BACKEND: "backend"        // pre-fetched from the WP2 Express API (future)
});

// Payload fields kept on every task, in Listing 3.1 naming.
const MICRO_TASK_FIELDS = Object.freeze([
    "task_id",
    "user_id",
    "target_domain",
    "skill_tier",
    "task_type",
    "prompt",
    "code_snippet",
    "options",
    "expected_answer",
    "estimated_duration_sec",
    "target_workspace_uri",
    "learning_objective",
    "difficulty",
    "shaping_week",
    "explanation",
    "reflection_prompt"
]);

// Local fallback seed tasks. The first one is the task previously hardcoded in content.js.
const LOCAL_SEED_TASKS = Object.freeze([
    {
        task_id: "fallback_js_001",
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
        task_id: "fallback_js_002",
        user_id: null,
        target_domain: "JavaScript",
        skill_tier: "Week_1_Recall",
        task_type: "multiple_choice",
        prompt: "What does this snippet print?",
        code_snippet: "console.log([1, 2, 3].length);",
        options: ["2", "3", "4", "undefined"],
        expected_answer: "3",
        estimated_duration_sec: 15,
        target_workspace_uri: "vscode://"
    },
    {
        task_id: "fallback_js_003",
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
    },
    {
        task_id: "fallback_js_004",
        user_id: null,
        target_domain: "JavaScript",
        skill_tier: "Week_1_Recall",
        task_type: "multiple_choice",
        prompt: "Which keyword declares a block-scoped variable that cannot be reassigned?",
        code_snippet: null,
        options: ["var", "let", "const", "static"],
        expected_answer: "const",
        estimated_duration_sec: 15,
        target_workspace_uri: "vscode://"
    }
]);

class TaskVaultError extends Error {
    constructor(message, cause) {
        const detail = cause && cause.message ? `: ${cause.message}` : "";
        super(`${message}${detail}`);
        this.name = "TaskVaultError";
        this.cause = cause;
    }
}

// ---------------------------------------------------------------------------
// Pure helpers (no IndexedDB access) — unit tested directly in Node.
// ---------------------------------------------------------------------------

function toOptionalString(value) {
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
    }
    return null;
}

/**
 * Convert any supported task shape into the flat Listing 3.1 payload, or null if invalid.
 * Accepted shapes:
 *  - flat payload (as used by content.js and the seed tasks)
 *  - Listing 3.1 envelope: { user_id, target_domain, skill_tier, micro_task: { ... } }
 *  - WP2 micro_tasks row:  prompt_text / est_duration_sec instead of prompt / estimated_duration_sec
 */
function normalizeMicroTask(raw) {
    if (!raw || typeof raw !== "object") {
        return null;
    }

    const source = raw.micro_task && typeof raw.micro_task === "object"
        ? {
            ...raw.micro_task,
            user_id: raw.micro_task.user_id ?? raw.user_id,
            target_domain: raw.micro_task.target_domain ?? raw.target_domain,
            skill_tier: raw.micro_task.skill_tier ?? raw.skill_tier
        }
        : raw;

    const taskId = toOptionalString(source.task_id);
    const prompt = toOptionalString(source.prompt ?? source.prompt_text);

    if (!taskId || !taskId.trim() || !prompt || !prompt.trim()) {
        return null;
    }

    const duration = Number(source.estimated_duration_sec ?? source.est_duration_sec);

    const shapingWeek = Number(source.shaping_week);

    return {
        task_id: taskId.trim(),
        user_id: toOptionalString(source.user_id),
        target_domain: toOptionalString(source.target_domain),
        skill_tier: toOptionalString(source.skill_tier),
        task_type: toOptionalString(source.task_type),
        prompt,
        code_snippet: toOptionalString(source.code_snippet),
        options: Array.isArray(source.options)
            ? source.options.map(toOptionalString).filter((option) => option !== null)
            : null,
        expected_answer: toOptionalString(source.expected_answer),
        estimated_duration_sec: Number.isFinite(duration) && duration > 0 ? duration : null,
        target_workspace_uri: toOptionalString(source.target_workspace_uri),
        learning_objective: toOptionalString(source.learning_objective),
        difficulty: toOptionalString(source.difficulty),
        shaping_week: Number.isInteger(shapingWeek) && shapingWeek >= 1 && shapingWeek <= 4 ? shapingWeek : null,
        explanation: toOptionalString(source.explanation),
        reflection_prompt: toOptionalString(source.reflection_prompt)
    };
}

// A brand-new cache record for a normalized payload.
function buildCacheRecord(payload, { source, now }) {
    return {
        ...payload,
        cache_status: TASK_CACHE_STATUS.AVAILABLE,
        source,
        cached_at: now,
        updated_at: now,
        consumed_at: null,
        resolved_at: null
    };
}

// Refresh a record's task content (e.g. re-sent by the backend) while keeping its local history.
function mergeTaskRecord(existing, payload, { source, now }) {
    return {
        ...payload,
        cache_status: existing.cache_status || TASK_CACHE_STATUS.AVAILABLE,
        source,
        cached_at: existing.cached_at ?? now,
        updated_at: now,
        consumed_at: existing.consumed_at ?? null,
        resolved_at: existing.resolved_at ?? null
    };
}

function isValidCacheStatus(status) {
    return Object.values(TASK_CACHE_STATUS).includes(status);
}

// Return an updated copy of a record with the new cache status and timestamps.
function applyTaskStatus(record, status, now) {
    if (!isValidCacheStatus(status)) {
        throw new TaskVaultError(`Unknown task status "${status}"`);
    }

    const updated = { ...record, cache_status: status, updated_at: now };

    if (status === TASK_CACHE_STATUS.AVAILABLE) {
        updated.consumed_at = null;
        updated.resolved_at = null;
    } else if (status === TASK_CACHE_STATUS.CONSUMED) {
        updated.consumed_at = now;
        updated.resolved_at = null;
    } else {
        // completed or dismissed
        updated.resolved_at = now;
    }

    return updated;
}

/**
 * Pick the next task to show from cached records. Only "available" tasks qualify.
 *
 * Isolation rules:
 * - When `userId` is specified, only backend tasks belonging to that exact user qualify.
 * - When `allowSeedFallback` is false (connected backend mode), bundled demo seed tasks
 *   are strictly excluded so they can never masquerade as real generated exercises.
 * - Oldest cached first; task_id breaks ties so the choice is deterministic.
 */
function selectAvailableTask(
    records,
    { userId = null, targetDomain, skillTier, taskType, allowSeedFallback = true } = {}
) {
    const candidates = (Array.isArray(records) ? records : []).filter((record) => {
        if (!record || record.cache_status !== TASK_CACHE_STATUS.AVAILABLE) {
            return false;
        }
        if (record.source === TASK_SOURCE.SEED) {
            if (!allowSeedFallback) {
                return false;
            }
        } else if (userId && record.user_id && record.user_id !== userId) {
            return false;
        }
        if (targetDomain && record.target_domain !== targetDomain) {
            return false;
        }
        if (skillTier && record.skill_tier !== skillTier) {
            return false;
        }
        if (taskType && record.task_type !== taskType) {
            return false;
        }
        return true;
    });

    // Prefer backend/Gemini-generated tasks over bundled fallback seed tasks.
    const sourceRank = (record) => (record.source === TASK_SOURCE.BACKEND ? 0 : 1);

    candidates.sort((a, b) =>
        sourceRank(a) - sourceRank(b) ||
        (a.cached_at ?? 0) - (b.cached_at ?? 0) ||
        String(a.task_id).localeCompare(String(b.task_id))
    );

    return candidates[0] || null;
}

// Strip local cache metadata so only the Listing 3.1 payload leaves the vault.
function toMicroTaskPayload(record) {
    if (!record) {
        return null;
    }

    const payload = {};
    for (const field of MICRO_TASK_FIELDS) {
        payload[field] = record[field] ?? null;
    }
    return payload;
}

// Safe task to use when IndexedDB is unavailable or has no available task.
function getLocalFallbackTask() {
    return normalizeMicroTask(structuredClone(LOCAL_SEED_TASKS[0]));
}

// ---------------------------------------------------------------------------
// IndexedDB access
// ---------------------------------------------------------------------------

let taskVaultConnection = null; // Promise<IDBDatabase>, reused while the service worker lives
let taskVaultInitialization = null; // Promise of the one-time open + seed

function upgradeTaskVault(db, oldVersion) {
    // Versioned migrations: add a new `if (oldVersion < N)` block when the schema changes.
    if (oldVersion < 1) {
        const store = db.createObjectStore(TASK_STORE_NAME, { keyPath: "task_id" });
        store.createIndex("task_id", "task_id", { unique: true });
        store.createIndex("target_domain", "target_domain", { unique: false });
        store.createIndex("skill_tier", "skill_tier", { unique: false });
        store.createIndex("task_type", "task_type", { unique: false });
        store.createIndex("cache_status", "cache_status", { unique: false });
    }
}

// Open (and create/upgrade if needed) the database. Safe to call repeatedly.
function openTaskVault() {
    if (taskVaultConnection) {
        return taskVaultConnection;
    }

    const factory = globalThis.indexedDB;

    if (!factory) {
        return Promise.reject(new TaskVaultError("IndexedDB is not available in this context"));
    }

    taskVaultConnection = new Promise((resolve, reject) => {
        let request;

        try {
            request = factory.open(TASK_VAULT_DB_NAME, TASK_VAULT_DB_VERSION);
        } catch (error) {
            reject(new TaskVaultError("Could not open the task vault", error));
            return;
        }

        request.onupgradeneeded = (event) => {
            try {
                upgradeTaskVault(request.result, event.oldVersion);
            } catch (error) {
                console.error("[TaskVault] Schema upgrade failed:", error);
                request.transaction.abort();
            }
        };

        request.onsuccess = () => {
            const db = request.result;

            // Another context needs a newer version: release this connection.
            db.onversionchange = () => {
                db.close();
                taskVaultConnection = null;
                taskVaultInitialization = null;
            };

            // The browser closed the connection unexpectedly (e.g. storage cleared).
            db.onclose = () => {
                taskVaultConnection = null;
                taskVaultInitialization = null;
            };

            resolve(db);
        };

        request.onerror = () => {
            reject(new TaskVaultError("Could not open the task vault", request.error));
        };

        request.onblocked = () => {
            console.warn("[TaskVault] Database upgrade is blocked by another open connection.");
        };
    }).catch((error) => {
        // Allow the next call to retry instead of caching the failure.
        taskVaultConnection = null;
        throw error;
    });

    return taskVaultConnection;
}

/**
 * Run work inside one micro_tasks transaction. `work(store, setResult)` issues requests
 * with callbacks; the promise resolves with the result only after the transaction commits,
 * and rejects with a TaskVaultError if any request fails or the transaction aborts.
 */
function runTaskTransaction(mode, work) {
    return openTaskVault().then((db) => new Promise((resolve, reject) => {
        let transaction;
        let result;
        let settled = false;

        const fail = (error) => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        };

        try {
            transaction = db.transaction(TASK_STORE_NAME, mode);
        } catch (error) {
            fail(new TaskVaultError("Could not start a task vault transaction", error));
            return;
        }

        transaction.oncomplete = () => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };

        transaction.onabort = () => {
            fail(new TaskVaultError("Task vault transaction was aborted", transaction.error));
        };

        // A failed request bubbles here, then the transaction aborts (handled above).
        transaction.onerror = () => {};

        try {
            work(transaction.objectStore(TASK_STORE_NAME), (value) => {
                result = value;
            });
        } catch (error) {
            try {
                transaction.abort();
            } catch (abortError) {
                // Already finished; the original error is reported below.
            }
            fail(new TaskVaultError("Task vault transaction failed", error));
        }
    }));
}

/**
 * Insert tasks that are not cached yet. Existing records are left untouched
 * (their status and history are preserved), so this is safe to repeat.
 */
function insertTasks(rawTasks, { source = TASK_SOURCE.BACKEND, now = Date.now() } = {}) {
    const payloads = (Array.isArray(rawTasks) ? rawTasks : []).map(normalizeMicroTask);
    const validPayloads = payloads.filter(Boolean);
    const summary = { inserted: 0, existing: 0, skipped: payloads.length - validPayloads.length };

    if (validPayloads.length === 0) {
        return Promise.resolve(summary);
    }

    return runTaskTransaction("readwrite", (store, setResult) => {
        setResult(summary);

        for (const payload of validPayloads) {
            const lookup = store.get(payload.task_id);

            lookup.onsuccess = () => {
                if (lookup.result) {
                    summary.existing += 1;
                    return;
                }

                const addRequest = store.add(buildCacheRecord(payload, { source, now }));

                addRequest.onsuccess = () => {
                    summary.inserted += 1;
                };

                addRequest.onerror = (event) => {
                    // Already inserted by a concurrent call: not an error for seeding.
                    if (addRequest.error && addRequest.error.name === "ConstraintError") {
                        event.preventDefault();
                        if (typeof event.stopPropagation === "function") {
                            event.stopPropagation();
                        }
                        summary.existing += 1;
                    }
                };
            };
        }
    });
}

/**
 * Insert new tasks or refresh the content of existing ones (keeps local status/history).
 * Intended for tasks pre-fetched from the WP2 backend.
 */
function upsertTasks(rawTasks, { source = TASK_SOURCE.BACKEND, now = Date.now() } = {}) {
    const payloads = (Array.isArray(rawTasks) ? rawTasks : []).map(normalizeMicroTask);
    const validPayloads = payloads.filter(Boolean);
    const summary = { inserted: 0, updated: 0, skipped: payloads.length - validPayloads.length };

    if (validPayloads.length === 0) {
        return Promise.resolve(summary);
    }

    return runTaskTransaction("readwrite", (store, setResult) => {
        setResult(summary);

        for (const payload of validPayloads) {
            const lookup = store.get(payload.task_id);

            lookup.onsuccess = () => {
                const existing = lookup.result;

                store.put(existing
                    ? mergeTaskRecord(existing, payload, { source, now })
                    : buildCacheRecord(payload, { source, now }));

                if (existing) {
                    summary.updated += 1;
                } else {
                    summary.inserted += 1;
                }
            };
        }
    });
}

// Insert the bundled seed tasks that are missing. Never duplicates or resets existing ones.
function seedLocalTasks(now = Date.now()) {
    return insertTasks(LOCAL_SEED_TASKS, { source: TASK_SOURCE.SEED, now });
}

// Open the database and make sure the seed tasks exist (once per service-worker lifetime).
function initTaskVault() {
    if (!taskVaultInitialization) {
        taskVaultInitialization = openTaskVault()
            .then(() => seedLocalTasks())
            .catch((error) => {
                taskVaultInitialization = null;
                throw error;
            });
    }

    return taskVaultInitialization;
}

// Next available task payload (without cache metadata), or null if none qualifies.
function getAvailableTask(criteria = {}) {
    return runTaskTransaction("readonly", (store, setResult) => {
        setResult(null);

        const request = store.index("cache_status").getAll(TASK_CACHE_STATUS.AVAILABLE);

        request.onsuccess = () => {
            setResult(toMicroTaskPayload(selectAvailableTask(request.result, criteria)));
        };
    });
}

// Full stored record (payload + cache metadata), or null.
function getTask(taskId) {
    return runTaskTransaction("readonly", (store, setResult) => {
        setResult(null);

        const request = store.get(String(taskId));

        request.onsuccess = () => {
            setResult(request.result || null);
        };
    });
}

// Every stored record — handy for debugging in DevTools.
function getAllTasks() {
    return runTaskTransaction("readonly", (store, setResult) => {
        setResult([]);

        const request = store.getAll();

        request.onsuccess = () => {
            setResult(request.result);
        };
    });
}

// Update a task's cache status. Resolves true if the task existed, false otherwise.
function markTaskStatus(taskId, status, now = Date.now()) {
    if (!isValidCacheStatus(status)) {
        return Promise.reject(new TaskVaultError(`Unknown task status "${status}"`));
    }

    if (taskId === null || taskId === undefined) {
        return Promise.resolve(false);
    }

    return runTaskTransaction("readwrite", (store, setResult) => {
        setResult(false);

        const lookup = store.get(String(taskId));

        lookup.onsuccess = () => {
            if (!lookup.result) {
                return;
            }

            store.put(applyTaskStatus(lookup.result, status, now));
            setResult(true);
        };
    });
}

/**
 * Authoritatively reconciles IndexedDB backend tasks against PostgreSQL:
 * - Removes backend tasks belonging to any other user (strict user isolation).
 * - Reconciles `resolvedTasks` (`completed` / `dismissed`) into IndexedDB.
 * - Removes stale `available` / `consumed` backend tasks that are no longer present in
 *   PostgreSQL's `availableTaskIds` (e.g., invalidated after a domain change or deleted),
 *   unless preserved by a locally pending offline action (`protectedTaskIds`).
 * - Preserves completed/dismissed history and never touches bundled offline seed records.
 */
function reconcileBackendVault({
    userId,
    availableTaskIds = null,
    resolvedTasks = [],
    protectedTaskIds = [],
    now = Date.now()
} = {}) {
    const authoritativeAvailableSet = Array.isArray(availableTaskIds)
        ? new Set(availableTaskIds.map(String))
        : null;
    const protectedSet = new Set((Array.isArray(protectedTaskIds) ? protectedTaskIds : []).map(String));
    const resolvedMap = new Map();

    for (const item of Array.isArray(resolvedTasks) ? resolvedTasks : []) {
        if (
            item?.task_id &&
            (item.status === TASK_CACHE_STATUS.COMPLETED ||
                item.status === TASK_CACHE_STATUS.DISMISSED)
        ) {
            resolvedMap.set(String(item.task_id), item.status);
        }
    }

    const summary = { reconciled: 0, prunedStale: 0, prunedOtherUsers: 0 };

    return runTaskTransaction("readwrite", (store, setResult) => {
        setResult(summary);

        const request = store.getAll();
        request.onsuccess = () => {
            const allRecords = Array.isArray(request.result) ? request.result : [];

            for (const record of allRecords) {
                if (!record || record.source !== TASK_SOURCE.BACKEND) {
                    continue;
                }

                const taskId = String(record.task_id);

                // 1. Strict user isolation: drop cached backend tasks from any other account.
                if (userId && record.user_id && record.user_id !== userId) {
                    store.delete(taskId);
                    summary.prunedOtherUsers += 1;
                    continue;
                }

                // 2. Apply authoritative completed/dismissed statuses from PostgreSQL.
                if (resolvedMap.has(taskId)) {
                    const targetStatus = resolvedMap.get(taskId);
                    if (record.cache_status !== targetStatus) {
                        store.put(applyTaskStatus(record, targetStatus, now));
                        summary.reconciled += 1;
                    }
                    continue;
                }

                // 3. Remove stale uncompleted backend tasks no longer available in PostgreSQL.
                if (
                    authoritativeAvailableSet &&
                    !protectedSet.has(taskId) &&
                    (record.cache_status === TASK_CACHE_STATUS.AVAILABLE ||
                        record.cache_status === TASK_CACHE_STATUS.CONSUMED) &&
                    !authoritativeAvailableSet.has(taskId)
                ) {
                    store.delete(taskId);
                    summary.prunedStale += 1;
                }
            }
        };
    });
}

/**
 * Clears all cached backend tasks from IndexedDB (e.g., on user logout or account switch)
 * while leaving offline seed records intact.
 */
function clearBackendTasks() {
    const summary = { deleted: 0 };

    return runTaskTransaction("readwrite", (store, setResult) => {
        setResult(summary);

        const request = store.getAll();
        request.onsuccess = () => {
            const allRecords = Array.isArray(request.result) ? request.result : [];
            for (const record of allRecords) {
                if (record && record.source === TASK_SOURCE.BACKEND) {
                    store.delete(record.task_id);
                    summary.deleted += 1;
                }
            }
        };
    });
}

// Close the connection (used by tests to simulate a service-worker restart).
async function closeTaskVault() {
    const pending = taskVaultConnection;

    taskVaultConnection = null;
    taskVaultInitialization = null;

    if (pending) {
        try {
            (await pending).close();
        } catch (error) {
            // Opening had failed; nothing to close.
        }
    }
}

// Allow Node-based unit tests to import the same code the service worker uses.
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        TASK_VAULT_DB_NAME,
        TASK_VAULT_DB_VERSION,
        TASK_STORE_NAME,
        TASK_CACHE_STATUS,
        TASK_SOURCE,
        LOCAL_SEED_TASKS,
        TaskVaultError,
        normalizeMicroTask,
        buildCacheRecord,
        mergeTaskRecord,
        applyTaskStatus,
        selectAvailableTask,
        toMicroTaskPayload,
        getLocalFallbackTask,
        openTaskVault,
        initTaskVault,
        insertTasks,
        upsertTasks,
        seedLocalTasks,
        getAvailableTask,
        getTask,
        getAllTasks,
        markTaskStatus,
        reconcileBackendVault,
        clearBackendTasks,
        closeTaskVault
    };
}
