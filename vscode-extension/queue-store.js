// Durable T3 queue: one file per session, under the extension's global storage folder.
//
// VS Code saves an extension's globalState as a single block, so two windows updating a queue
// there silently overwrite each other. With one file per session, a window only ever creates,
// rewrites or deletes the session it is handling. A session uploaded by two windows at once is
// de-duplicated by the server on clientSessionId.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const UNOWNED = "unowned";

const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 32);

function createQueueStore(rootDir) {
    const folder = (kind, userId) => path.join(rootDir, kind, userId ? hash(userId) : UNOWNED);
    const fileFor = (kind, userId, item) =>
        path.join(folder(kind, userId), `${hash(item.clientSessionId)}.json`);

    function write(file, item) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(item), "utf8");
        // Windows refuses to replace a file another window is reading, so try again briefly.
        for (let attempt = 1; ; attempt += 1) {
            try {
                fs.renameSync(temp, file);
                return;
            } catch (error) {
                if (attempt >= 20) {
                    throw error; // the .tmp file stays on disk, so nothing is lost
                }
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
        }
    }

    function remove(file) {
        fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 10 });
    }

    // Oldest first. A file that another window just removed, or that is unreadable, is skipped.
    function list(kind, userId) {
        const dir = folder(kind, userId);
        let names;
        try {
            names = fs.readdirSync(dir);
        } catch (error) {
            if (error.code === "ENOENT") {
                return [];
            }
            throw error;
        }
        const items = [];
        for (const name of names) {
            if (!name.endsWith(".json")) {
                continue;
            }
            try {
                items.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
            } catch {
                // Left in place for inspection.
            }
        }
        const order = (item) => `${item.startTimestamp}|${item.clientSessionId}`;
        return items.sort((a, b) => order(a).localeCompare(order(b)));
    }

    return {
        list,
        put: (kind, userId, item) => write(fileFor(kind, userId, item), item),
        // Never re-creates a session that another window has already uploaded and removed.
        update(kind, userId, item) {
            const file = fileFor(kind, userId, item);
            if (fs.existsSync(file)) {
                write(file, item);
            }
        },
        remove: (kind, userId, item) => remove(fileFor(kind, userId, item))
    };
}

module.exports = { createQueueStore };
