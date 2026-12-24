import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const RUNTIME_JS_FILES = [
    "background.js",
    "content.js",
    "keyboard-shield.js",
    "dashboard-bridge.js",
    "progression-config.js",
    "schedule-enforcer.js",
    "session-manager.js",
    "task-vault.js",
    "workspace-launcher.js"
];

const ICON_FILES = [
    "icons/icon-16.png",
    "icons/icon-32.png",
    "icons/icon-48.png",
    "icons/icon-128.png"
];

function isLocalhostHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/\.+$/, "");
    return (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "0.0.0.0" ||
        /^127(\.\d{1,3}){3}$/.test(host) ||
        host === "::1" ||
        host === "[::1]" ||
        host === "[::]" ||
        /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/.test(host)
    );
}

export function validateOrigin(rawValue, label, { requireHttps = true, forbidLocalhost = true } = {}) {
    const trimmed = String(rawValue || "").trim();
    if (!trimmed) {
        throw new Error(`${label} is required for Chrome extension packaging.`);
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`${label} must be a valid URL (received "${trimmed}").`);
    }
    if (requireHttps && parsed.protocol !== "https:") {
        throw new Error(`${label} must use https:// in production (received "${parsed.origin}").`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`${label} must use http:// or https:// (received "${parsed.origin}").`);
    }
    if (forbidLocalhost && isLocalhostHost(parsed.hostname)) {
        throw new Error(`${label} cannot point to localhost or loopback in production (received "${parsed.origin}").`);
    }
    return parsed.origin;
}

export function resolveChromeBuildConfig({ mode = "prod", env = process.env } = {}) {
    if (mode === "dev") {
        const apiOrigin = env.SCROLLSHIFT_API_ORIGIN
            ? validateOrigin(env.SCROLLSHIFT_API_ORIGIN, "SCROLLSHIFT_API_ORIGIN", {
                requireHttps: false,
                forbidLocalhost: false
            })
            : "http://localhost:4000";
        const dashboardOrigin = env.SCROLLSHIFT_DASHBOARD_ORIGIN
            ? validateOrigin(env.SCROLLSHIFT_DASHBOARD_ORIGIN, "SCROLLSHIFT_DASHBOARD_ORIGIN", {
                requireHttps: false,
                forbidLocalhost: false
            })
            : "http://localhost:5173";

        const apiOrigins = [apiOrigin];
        const dashboardOrigins = [dashboardOrigin];
        if (apiOrigin === "http://localhost:4000") {
            apiOrigins.push("http://127.0.0.1:4000");
        }
        if (dashboardOrigin === "http://localhost:5173") {
            dashboardOrigins.push("http://127.0.0.1:5173");
        }
        return {
            mode: "dev",
            requireHttpsApi: false,
            apiOrigins,
            dashboardOrigins
        };
    }

    const apiOrigin = validateOrigin(env.SCROLLSHIFT_API_ORIGIN, "SCROLLSHIFT_API_ORIGIN", {
        requireHttps: true,
        forbidLocalhost: true
    });
    const dashboardOrigin = validateOrigin(env.SCROLLSHIFT_DASHBOARD_ORIGIN, "SCROLLSHIFT_DASHBOARD_ORIGIN", {
        requireHttps: true,
        forbidLocalhost: true
    });

    return {
        mode: "prod",
        requireHttpsApi: true,
        apiOrigins: [apiOrigin],
        dashboardOrigins: [dashboardOrigin]
    };
}

export function buildChromeExtension({
    mode = "prod",
    env = process.env,
    rootDir = ROOT_DIR,
    outDir = path.join(ROOT_DIR, "dist", "chrome-extension")
} = {}) {
    const config = resolveChromeBuildConfig({ mode, env });
    const baseManifest = JSON.parse(fs.readFileSync(path.join(rootDir, "manifest.json"), "utf8"));

    const generatedManifest = {
        ...baseManifest,
        name: "ScrollShift",
        host_permissions: config.apiOrigins.map((origin) => `${origin}/*`),
        externally_connectable: {
            matches: config.dashboardOrigins.map((origin) => `${origin}/*`)
        },
        content_scripts: (baseManifest.content_scripts || []).map((entry) => {
            if (Array.isArray(entry.js) && entry.js.includes("dashboard-bridge.js")) {
                return {
                    ...entry,
                    matches: config.dashboardOrigins.map((origin) => `${origin}/*`)
                };
            }
            return entry;
        })
    };

    const generatedExtensionConfig = `(function initScrollShiftExtensionConfig(root) {
    root.SCROLLSHIFT_EXT_CONFIG = Object.freeze({
        ALLOWED_DASHBOARD_ORIGINS: ${JSON.stringify(config.dashboardOrigins, null, 12)},
        DASHBOARD_TAB_PATTERNS: ${JSON.stringify(config.dashboardOrigins.map((origin) => `${origin}/*`), null, 12)},
        ALLOWED_API_ORIGINS: ${JSON.stringify(config.apiOrigins, null, 12)},
        REQUIRE_HTTPS_API: ${config.requireHttpsApi ? "true" : "false"}
    });
})(typeof globalThis !== "undefined" ? globalThis : self);
`;

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(outDir, "icons"), { recursive: true });

    fs.writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(generatedManifest, null, 2)}\n`, "utf8");
    fs.writeFileSync(path.join(outDir, "extension-config.js"), generatedExtensionConfig, "utf8");

    for (const relFile of RUNTIME_JS_FILES) {
        fs.copyFileSync(path.join(rootDir, relFile), path.join(outDir, relFile));
    }
    for (const relIcon of ICON_FILES) {
        fs.copyFileSync(path.join(rootDir, relIcon), path.join(outDir, relIcon));
    }

    return {
        outDir,
        config,
        files: ["manifest.json", "extension-config.js", ...RUNTIME_JS_FILES, ...ICON_FILES]
    };
}

function parseModeFromArgs(argv) {
    if (argv.includes("--dev")) {
        return "dev";
    }
    if (argv.includes("--prod")) {
        return "prod";
    }
    return process.env.NODE_ENV === "development" ? "dev" : "prod";
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const mode = parseModeFromArgs(process.argv.slice(2));
    const result = buildChromeExtension({ mode });
    console.log(
        `Built Chrome extension (${result.config.mode}) -> ${result.outDir}\n` +
        `  API origins: ${result.config.apiOrigins.join(", ")}\n` +
        `  Dashboard origins: ${result.config.dashboardOrigins.join(", ")}`
    );
}
