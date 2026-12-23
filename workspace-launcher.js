// [Workspace Launcher] Pure VS Code protocol URI validation, normalization,
// and launch-outcome constants shared across background.js, content.js, and tests.

const DEFAULT_WORKSPACE_URI = "vscode://";

const WORKSPACE_LAUNCH_OUTCOME = Object.freeze({
    INITIATED: "initiated",
    APPARENTLY_OPENED: "apparently_opened",
    OUTCOME_UNKNOWN: "outcome_unknown",
    FAILED: "failed",
    RETURNED_TO_BROWSER: "returned_to_browser"
});

const SUPPORTED_WORKSPACE_SCHEMES = new Set(["vscode:", "vscode-insiders:"]);

/**
 * Validates and converts an optional workspace URI or local project folder path
 * into a safe `vscode://` (or `vscode-insiders://`) URI.
 * Never hardcodes user filesystem paths; empty input falls back to `vscode://`.
 */
function buildWorkspaceUri(rawInput) {
    if (rawInput === null || rawInput === undefined || String(rawInput).trim() === "") {
        return {
            valid: true,
            uri: DEFAULT_WORKSPACE_URI,
            mode: "app_default",
            error: null
        };
    }

    const trimmed = String(rawInput).trim();

    if (/[\r\n\0]/.test(trimmed)) {
        return {
            valid: false,
            uri: null,
            mode: "invalid",
            error: "Workspace destination contains invalid control characters."
        };
    }

    // Explicit scheme check (e.g. vscode://, vscode-insiders://, or rejected schemes like javascript:/http:)
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            return {
                valid: false,
                uri: null,
                mode: "invalid",
                error: "Malformed VS Code workspace URI."
            };
        }

        const protocol = parsed.protocol.toLowerCase();
        if (!SUPPORTED_WORKSPACE_SCHEMES.has(protocol)) {
            return {
                valid: false,
                uri: null,
                mode: "invalid",
                error: `Unsupported protocol "${protocol}". Expected vscode:// or a project folder path.`
            };
        }

        return {
            valid: true,
            uri: parsed.href,
            mode: parsed.hostname === "file" ? "workspace_path" : "app_default",
            error: null
        };
    }

    // Reject parent traversal or relative paths for safety
    if (/(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) {
        return {
            valid: false,
            uri: null,
            mode: "invalid",
            error: "Relative parent path segments (..) are not allowed in workspace paths."
        };
    }

    // Windows drive path (e.g. C:\Projects\app or C:/Projects/app)
    const winMatch = trimmed.match(/^([a-zA-Z]):[\\/](.*)$/);
    if (winMatch) {
        const drive = winMatch[1].toUpperCase();
        const rest = winMatch[2]
            .replace(/\\/g, "/")
            .replace(/^\/+/, "")
            .split("/")
            .filter(Boolean)
            .map((segment) => encodeURIComponent(segment))
            .join("/");
        return {
            valid: true,
            uri: rest ? `vscode://file/${drive}:/${rest}` : `vscode://file/${drive}:/`,
            mode: "workspace_path",
            error: null
        };
    }

    // POSIX absolute path (e.g. /Users/dev/project)
    if (trimmed.startsWith("/")) {
        const rest = trimmed
            .split("/")
            .filter(Boolean)
            .map((segment) => encodeURIComponent(segment))
            .join("/");
        return {
            valid: true,
            uri: rest ? `vscode://file/${rest}` : DEFAULT_WORKSPACE_URI,
            mode: rest ? "workspace_path" : "app_default",
            error: null
        };
    }

    return {
        valid: false,
        uri: null,
        mode: "invalid",
        error: "Enter a full folder path (e.g. C:\\Projects\\app or /path/to/app) or a vscode:// URI."
    };
}

/**
 * Resolves the destination URI cleanly using configured user workspace preference
 * first, then task-level workspace URI, then default `vscode://`.
 */
function resolveConfiguredWorkspaceUri({
    userWorkspaceUri = null,
    taskWorkspaceUri = null
} = {}) {
    if (userWorkspaceUri !== null && userWorkspaceUri !== undefined && String(userWorkspaceUri).trim() !== "") {
        return buildWorkspaceUri(userWorkspaceUri);
    }

    if (
        taskWorkspaceUri !== null &&
        taskWorkspaceUri !== undefined &&
        String(taskWorkspaceUri).trim() !== "" &&
        String(taskWorkspaceUri).trim() !== DEFAULT_WORKSPACE_URI
    ) {
        return buildWorkspaceUri(taskWorkspaceUri);
    }

    return {
        valid: true,
        uri: DEFAULT_WORKSPACE_URI,
        mode: "app_default",
        error: null
    };
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        DEFAULT_WORKSPACE_URI,
        WORKSPACE_LAUNCH_OUTCOME,
        buildWorkspaceUri,
        resolveConfiguredWorkspaceUri
    };
}
