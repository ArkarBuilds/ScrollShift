(function initScrollShiftExtensionConfig(root) {
    root.SCROLLSHIFT_EXT_CONFIG = Object.freeze({
        ALLOWED_DASHBOARD_ORIGINS: [
            "http://localhost:5173",
            "http://127.0.0.1:5173"
        ],
        DASHBOARD_TAB_PATTERNS: [
            "http://localhost:5173/*",
            "http://127.0.0.1:5173/*"
        ],
        ALLOWED_API_ORIGINS: [
            "http://localhost:4000",
            "http://127.0.0.1:4000"
        ],
        REQUIRE_HTTPS_API: false
    });
})(typeof globalThis !== "undefined" ? globalThis : self);
