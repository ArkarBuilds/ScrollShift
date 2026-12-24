console.log(
    "[Digital Self-Control] Content script initialized:",
    window.location.href
);

function detectTargetFeed(urlString){
    const url = new URL(urlString);

    const hostname = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();

    if (
        (hostname === "youtube.com" || hostname.endsWith(".youtube.com")) && 
         (path === "/shorts" || path.startsWith("/shorts/"))
    ){
        return "YOUTUBE_SHORTS";    
    }

     if (
        (hostname === "tiktok.com" || hostname.endsWith(".tiktok.com")) &&
        (path === "/" || path.startsWith("/foryou") || path.startsWith("/following") ||
            /^\/(explore|friends)(\/|$)/.test(path))
    ) {
        return "TIKTOK_FEED";
    }

     if (
        (hostname === "instagram.com" || hostname.endsWith(".instagram.com")) &&
        (path.startsWith("/reels") || path.startsWith("/reel/") ||
            // Reels opened from a profile: /<username>/reel/<id>/ and /<username>/reels/
            /^\/[^/]+\/reels?(\/|$)/.test(path))
    ) {
        return "INSTAGRAM_REELS";
    }

     if (
        (hostname === "reddit.com" || hostname.endsWith(".reddit.com")) &&
        (path === "/" || path.startsWith("/r/") ||
            /^\/(best|hot|new|top|rising|explore)(\/|$)/.test(path))
    ) {
        return "REDDIT_FEED";
    }

    return null;
}


const OVERLAY_HOST_ID = "unified-self-control-overlay";

function pauseElement(mediaEl) {
    if (mediaEl && typeof mediaEl.pause === "function" && !mediaEl.paused) {
        try {
            mediaEl.pause();
        } catch (err) {
            console.warn("[Digital Self-Control] Unable to pause media element:", err);
        }
    }
}

function handleActiveMediaPlay(event) {
    if (!document.getElementById(OVERLAY_HOST_ID)) {
        return;
    }

    const target = event.target;
    if (target instanceof HTMLMediaElement) {
        pauseElement(target);
    }
}

// "play" events and querySelectorAll do not cross shadow boundaries (Reddit's video player lives in
// one), so each open shadow root is visited and listened to separately.
const MEDIA_RESCAN_MS = 1000;
const guardedShadowRoots = new Set();
let mediaRescanTimer = null;

function pauseAllMedia(root = document) {
    root.querySelectorAll("video, audio").forEach(pauseElement);
    root.querySelectorAll("*").forEach((element) => {
        const shadow = element.shadowRoot;
        if (!shadow || element.id === OVERLAY_HOST_ID || typeof shadow.querySelectorAll !== "function") {
            return;
        }
        shadow.addEventListener("play", handleActiveMediaPlay, true);
        guardedShadowRoots.add(shadow);
        pauseAllMedia(shadow);
    });
}

function pauseBackgroundMedia() {
    pauseAllMedia();
    document.addEventListener("play", handleActiveMediaPlay, true);
    if (mediaRescanTimer === null && typeof setInterval === "function") {
        // Catches players the feed creates while the overlay is open.
        mediaRescanTimer = setInterval(() => {
            if (document.getElementById(OVERLAY_HOST_ID)) {
                pauseAllMedia();
            }
        }, MEDIA_RESCAN_MS);
    }
}

function resumeMediaListeners() {
    document.removeEventListener("play", handleActiveMediaPlay, true);
    guardedShadowRoots.forEach((shadow) => shadow.removeEventListener("play", handleActiveMediaPlay, true));
    guardedShadowRoots.clear();
    if (mediaRescanTimer !== null) {
        clearInterval(mediaRescanTimer);
        mediaRescanTimer = null;
    }
}

// ---------------------------------------------------------------------------
// Keyboard and focus: while an overlay is open it behaves as a modal dialog.
// ---------------------------------------------------------------------------

const PAGE_SCROLL_KEYS = new Set([
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", " "
]);
let focusBeforeOverlay = null;
let recentFocusReclaims = [];

function overlayFocusables(shadowRoot) {
    if (typeof shadowRoot?.querySelectorAll !== "function") {
        return [];
    }
    return Array.from(shadowRoot.querySelectorAll("input, textarea, button, select, a[href]")).filter(
        (element) =>
            !element.disabled &&
            (typeof element.getClientRects !== "function" || element.getClientRects().length > 0)
    );
}

function focusOverlay() {
    const shadowRoot = document.getElementById(OVERLAY_HOST_ID)?.shadowRoot;
    if (!shadowRoot || (shadowRoot.activeElement && !shadowRoot.activeElement.disabled)) {
        return;
    }
    const focusables = overlayFocusables(shadowRoot);
    const target =
        focusables.find((element) => element.tagName === "INPUT" || element.tagName === "TEXTAREA") ||
        focusables[0] ||
        shadowRoot.querySelector?.('[role="dialog"]');
    target?.focus?.({ preventScroll: true });
}

function moveFocusWithinOverlay(shadowRoot, backwards) {
    const focusables = overlayFocusables(shadowRoot);
    if (focusables.length === 0) {
        return;
    }
    const index = focusables.indexOf(shadowRoot.activeElement);
    const last = focusables.length - 1;
    const next = backwards ? (index <= 0 ? last : index - 1) : index < 0 || index === last ? 0 : index + 1;
    focusables[next].focus();
}

// Scroll keys pressed inside the dialog would otherwise move the feed behind it. A dialog that is
// itself taller than the window keeps them, so its content stays reachable by keyboard.
function scrollsThePage(event, target, shadowRoot) {
    if (!PAGE_SCROLL_KEYS.has(event.key)) {
        return false;
    }
    const isPageKey = event.key === "PageUp" || event.key === "PageDown";
    const tag = target?.tagName;
    if (!isPageKey && (tag === "INPUT" || tag === "TEXTAREA" || (tag === "BUTTON" && event.key === " "))) {
        return false;
    }
    const dialog = shadowRoot.querySelector?.('[role="dialog"]');
    return !(dialog && dialog.scrollHeight > dialog.clientHeight);
}

// Called by keyboard-shield.js in the capture phase, before the site sees the key.
function handleOverlayKey(event) {
    const host = document.getElementById(OVERLAY_HOST_ID);
    if (!host) {
        return;
    }

    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const inside = path.includes(host);
    const isBrowserShortcut =
        event.ctrlKey || event.metaKey || event.altKey || /^F\d+$/.test(event.key);
    if (!inside && isBrowserShortcut) {
        return;
    }

    event.stopImmediatePropagation();

    if (inside) {
        if (event.type !== "keydown") {
            return;
        }
        if (event.key === "Tab") {
            event.preventDefault();
            moveFocusWithinOverlay(host.shadowRoot, event.shiftKey);
            return;
        }
        if (scrollsThePage(event, path[0], host.shadowRoot)) {
            event.preventDefault();
        }
        // The event stops here, so hand it to the field's own handler (Enter to submit).
        path[0]?.scrollShiftKeydown?.(event);
        return;
    }

    // A key aimed at the page behind the dialog must not scroll or drive the feed.
    if (event.key === "Tab" || event.key.length === 1 || PAGE_SCROLL_KEYS.has(event.key)) {
        event.preventDefault();
    }
    if (event.type === "keydown") {
        focusOverlay();
    }
}

globalThis.scrollShiftKeyHandler = handleOverlayKey;

// Some sites pull focus to their own controls while the dialog is open. The limit stops two
// competing focus traps from looping.
document.addEventListener(
    "focusin",
    (event) => {
        const host = document.getElementById(OVERLAY_HOST_ID);
        if (!host || event.target === host) {
            return;
        }
        const now = Date.now();
        recentFocusReclaims = recentFocusReclaims.filter((at) => now - at < 1000);
        if (recentFocusReclaims.length >= 5) {
            return;
        }
        recentFocusReclaims.push(now);
        setTimeout(focusOverlay, 0);
    },
    true
);

function mountOverlay(host) {
    if (!focusBeforeOverlay) {
        focusBeforeOverlay = document.activeElement || null;
    }
    document.documentElement.appendChild(host);
    focusOverlay();
    reportFeedAttention();
}

function removeInterventionOverlay() {
    const existingHost = document.getElementById(OVERLAY_HOST_ID);

    if (existingHost) {
        existingHost.remove();
        const previous = focusBeforeOverlay;
        focusBeforeOverlay = null;
        if (previous && previous !== document.body && previous.isConnected) {
            previous.focus?.({ preventScroll: true });
        }
    }

    resumeMediaListeners();
    reportFeedAttention();
}

function isValidMicroTask(task) {
    return Boolean(
        task &&
        typeof task === "object" &&
        typeof task.prompt === "string" &&
        task.prompt.trim().length > 0
    );
}

function attachOverlayKeyboardGuard(shadowRoot) {
    if (!shadowRoot || typeof shadowRoot.addEventListener !== "function") {
        return;
    }

    const isolateKeyboardEvent = (event) => {
        // Prevent composed keyboard events from bubbling out of the Shadow DOM to
        // host-page global shortcut handlers (e.g. YouTube/Reddit/Instagram/TikTok),
        // where event.target is retargeted to the <div> overlay host instead of the
        // focused <input>/<textarea>, causing site hotkeys (such as 'b', 'k', 'm', 'f')
        // to call preventDefault() and block normal typing.
        if (typeof event.stopPropagation === "function") {
            event.stopPropagation();
        }
    };

    shadowRoot.addEventListener("keydown", isolateKeyboardEvent);
    shadowRoot.addEventListener("keypress", isolateKeyboardEvent);
    shadowRoot.addEventListener("keyup", isolateKeyboardEvent);
}

function isHardBlockOverlayActive() {
    const existingHost = document.getElementById(OVERLAY_HOST_ID);
    return Boolean(existingHost && existingHost.dataset.overlayMode === "hard_block");
}

function showHardBlockOverlay(feedType, commitment = null) {
    const existingHost = document.getElementById(OVERLAY_HOST_ID);
    const commitmentKey = commitment?.eventId || commitment?.startTime || "active";

    if (
        existingHost &&
        existingHost.dataset.overlayMode === "hard_block" &&
        existingHost.dataset.feedType === feedType &&
        existingHost.dataset.commitmentKey === commitmentKey
    ) {
        return;
    }

    if (existingHost) {
        existingHost.remove();
    }

    // Pause any playing or auto-playing background media while hard-blocked.
    pauseBackgroundMedia();

    const host = document.createElement("div");
    host.id = OVERLAY_HOST_ID;
    host.dataset.feedType = feedType;
    host.dataset.overlayMode = "hard_block";
    host.dataset.commitmentKey = commitmentKey;

    host.style.cssText = `
        all: initial;
        position: fixed;
        inset: 0;
        display: block;
        z-index: 2147483647;
    `;

    const shadowRoot = host.attachShadow({ mode: "open" });
    attachOverlayKeyboardGuard(shadowRoot);
    const style = document.createElement("style");

    style.textContent = `
        *, *::before, *::after {
            box-sizing: border-box;
        }

        .backdrop {
            position: fixed;
            inset: 0;
            display: grid;
            place-items: center;
            padding: 20px;
            background: rgba(15, 23, 42, 0.84);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
            overflow-y: auto;
        }

        .card {
            position: relative;
            overflow: hidden;
            width: min(460px, 100%);
            padding: 36px 32px;
            border-radius: 12px;
            background: #1c3b2a;
            color: #ffffff;
            border: 1px solid rgba(179, 224, 194, 0.18);
            box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
        }

        .grain {
            pointer-events: none;
            position: absolute;
            inset: 0;
            width: 100%;
            height: 100%;
            opacity: 0.4;
            mix-blend-mode: overlay;
        }

        .content {
            position: relative;
            z-index: 1;
        }

        .card h2 {
            margin: 0 0 12px;
            font-size: 24px;
            font-weight: 600;
            line-height: 1.25;
            letter-spacing: -0.015em;
            color: #ffffff;
        }

        .card p {
            margin: 0;
            font-size: 14.5px;
            line-height: 1.6;
            color: rgba(215, 240, 223, 0.92);
        }

        .commitment-window {
            margin-top: 22px;
            padding-top: 16px;
            border-top: 1px solid rgba(179, 224, 194, 0.22);
        }

        .time-label {
            font-size: 12px;
            font-weight: 500;
            color: #b3e0c2;
            margin-bottom: 4px;
        }

        .time-value {
            font-size: 16px;
            font-weight: 600;
            color: #ffffff;
            font-variant-numeric: tabular-nums;
        }
    `;

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";

    const card = document.createElement("section");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "dsc-hard-block-title");
    card.tabIndex = -1;

    if (typeof document.createElementNS === "function") {
        const svgNs = "http://www.w3.org/2000/svg";
        const grainSvg = document.createElementNS(svgNs, "svg");
        grainSvg.setAttribute("aria-hidden", "true");
        grainSvg.setAttribute("class", "grain");

        const filter = document.createElementNS(svgNs, "filter");
        filter.setAttribute("id", "scrollshift-hardblock-grain");

        const turbulence = document.createElementNS(svgNs, "feTurbulence");
        turbulence.setAttribute("type", "fractalNoise");
        turbulence.setAttribute("baseFrequency", "0.85");
        turbulence.setAttribute("numOctaves", "4");
        turbulence.setAttribute("stitchTiles", "stitch");

        const colorMatrix = document.createElementNS(svgNs, "feColorMatrix");
        colorMatrix.setAttribute("type", "saturate");
        colorMatrix.setAttribute("values", "0");

        filter.append(turbulence, colorMatrix);

        const rect = document.createElementNS(svgNs, "rect");
        rect.setAttribute("width", "100%");
        rect.setAttribute("height", "100%");
        rect.setAttribute("filter", "url(#scrollshift-hardblock-grain)");

        grainSvg.append(filter, rect);
        card.appendChild(grainSvg);
    }

    const content = document.createElement("div");
    content.className = "content";

    const title = document.createElement("h2");
    title.id = "dsc-hard-block-title";
    title.textContent = "This time is reserved for your commitment.";

    const body = document.createElement("p");
    body.textContent =
        "Access to distracting feeds is paused during your scheduled commitment so you can stay focused.";

    content.append(title, body);

    if (commitment && typeof commitment.timeRangeLabel === "string" && commitment.timeRangeLabel.trim()) {
        const windowInfo = document.createElement("div");
        windowInfo.className = "commitment-window";

        const timeLabel = document.createElement("div");
        timeLabel.className = "time-label";
        timeLabel.textContent = "Protected commitment window";

        const timeValue = document.createElement("div");
        timeValue.className = "time-value";
        timeValue.textContent = commitment.timeRangeLabel;

        windowInfo.append(timeLabel, timeValue);
        content.appendChild(windowInfo);
    }

    card.appendChild(content);

    backdrop.appendChild(card);
    shadowRoot.append(style, backdrop);
    mountOverlay(host);

    // Record display confirmation telemetry via the background service worker.
    sendSessionMessage({
        type: "HARD_BLOCK_DISPLAYED",
        feedType,
        commitment,
        displayed: true
    });
}

const OVERLAY_TASK_TYPES = Object.freeze({
    multiple_choice: {
        label: "Multiple-Choice Quiz",
        snippetHeading: "Reference snippet",
        inputMode: "options",
        inputLabel: "Choose an answer",
        placeholder: ""
    },
    concept_recall: {
        label: "Concept & Syntax Recall",
        snippetHeading: "Example",
        inputMode: "text",
        inputLabel: "Your answer",
        placeholder: "Write a concise answer..."
    },
    code_reading: {
        label: "Code Reading",
        snippetHeading: "Code to read",
        inputMode: "text",
        inputLabel: "Your answer",
        placeholder: "What does this code evaluate to or do?"
    },
    output_prediction: {
        label: "Output Prediction",
        snippetHeading: "Predict the output",
        inputMode: "multiline",
        inputLabel: "Predicted output",
        placeholder: "Enter the expected output..."
    },
    fill_in_blank: {
        label: "Fill-in-the-Blank",
        snippetHeading: "Complete the blank",
        inputMode: "code_line",
        inputLabel: "Missing code",
        placeholder: "Type the missing code or keyword..."
    },
    bug_fix: {
        label: "Bug Fixing",
        snippetHeading: "Spot and fix the bug",
        inputMode: "multiline",
        inputLabel: "Corrected code",
        placeholder: "Write the corrected code or fixed line..."
    },
    logic_exercise: {
        label: "Logic Exercises",
        snippetHeading: "Code context",
        inputMode: "text",
        inputLabel: "Your answer",
        placeholder: "Enter your answer or reasoning..."
    }
});

function getTaskTypeConfig(task) {
    const base = OVERLAY_TASK_TYPES[task?.task_type] || {
        label: "Coding Exercise",
        snippetHeading: "Code snippet",
        inputMode: "text",
        inputLabel: "Your answer",
        placeholder: "Enter your answer..."
    };
    const hasOptions = Array.isArray(task?.options) && task.options.length > 0;
    return {
        ...base,
        inputMode: hasOptions ? "options" : base.inputMode === "options" ? "text" : base.inputMode
    };
}

function showInterventionOverlay(feedType, microTask = null, overlayOptions = {}) {
    // Prevent duplicate overlays for the same feed
    const existingHost = document.getElementById(OVERLAY_HOST_ID);

    if (
        existingHost &&
        existingHost.dataset.overlayMode === "micro_task" &&
        existingHost.dataset.feedType === feedType
    ) {
        return;
    }

    if (existingHost) {
        existingHost.remove();
    }

    // Pause any playing or auto-playing background media (FR-06 / TC-03)
    pauseBackgroundMedia();

    // Create the Shadow DOM host
    const host = document.createElement("div");

    host.id = OVERLAY_HOST_ID;
    host.dataset.feedType = feedType;
    host.dataset.overlayMode = "micro_task";

    host.style.cssText = `
        all: initial;
        position: fixed;
        inset: 0;
        display: block;
        z-index: 2147483647;
    `;

    // Attach Shadow DOM
    const shadowRoot = host.attachShadow({ mode: "open" });
    attachOverlayKeyboardGuard(shadowRoot);

    // Create isolated styles
    const style = document.createElement("style");

    style.textContent = `
        *, *::before, *::after {
            box-sizing: border-box;
        }

        .backdrop {
            position: fixed;
            inset: 0;
            display: grid;
            place-items: center;
            padding: 16px;
            background: rgba(15, 23, 42, 0.72);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
            overflow-y: auto;
        }

        .modal {
            width: min(560px, 100%);
            max-height: calc(100vh - 32px);
            overflow-y: auto;
            overscroll-behavior: contain;
            padding: 24px 28px;
            border-radius: 12px;
            border: 1px solid #e2e8f0;
            background: #ffffff;
            color: #0f172a;
            box-shadow: 0 20px 50px rgba(15, 23, 42, 0.22);
        }

        .meta-row {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
            margin-bottom: 12px;
            font-size: 12px;
            color: #64748b;
        }

        .meta-domain {
            font-weight: 600;
            color: #0f172a;
        }

        .meta-duration {
            font-variant-numeric: tabular-nums;
        }

        .modal h2 {
            margin: 0 0 16px;
            font-size: 18px;
            font-weight: 600;
            line-height: 1.45;
            letter-spacing: -0.01em;
            color: #1c3b2a;
        }

        .modal p {
            margin: 0 0 16px;
            font-size: 14px;
            line-height: 1.6;
            color: #334155;
        }

        .code-container {
            margin: 0 0 16px;
            border-radius: 8px;
            overflow: hidden;
            border: 1px solid #e2e8f0;
        }

        .code-header {
            padding: 6px 14px;
            background: #f8fafc;
            border-bottom: 1px solid #e2e8f0;
            color: #64748b;
            font-size: 11px;
            font-weight: 500;
        }

        .code-block {
            margin: 0;
            padding: 14px;
            background: #0f172a;
            color: #f1f5f9;
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 12.5px;
            line-height: 1.55;
            max-height: 260px;
            overflow: auto;
            white-space: pre;
            tab-size: 4;
        }

        .input-group {
            margin-bottom: 16px;
        }

        .input-label {
            display: block;
            margin-bottom: 6px;
            font-size: 12px;
            font-weight: 600;
            color: #334155;
        }

        .input-hint {
            margin-top: 6px;
            font-size: 11px;
            color: #64748b;
        }

        .choices {
            display: grid;
            gap: 8px;
            margin-bottom: 16px;
        }

        .choice-btn {
            width: 100%;
            text-align: left;
            padding: 10px 14px;
            border: 1px solid #e2e8f0;
            border-radius: 8px;
            background: #ffffff;
            color: #0f172a;
            font-size: 14px;
            line-height: 1.4;
            cursor: pointer;
        }

        .choice-btn.selected {
            border-color: #1c3b2a;
            background: #f1faf3;
            color: #1c3b2a;
            font-weight: 600;
        }

        .choice-btn:focus-visible {
            outline: 2px solid #1c3b2a;
            outline-offset: 1px;
        }

        .answer-input {
            width: 100%;
            padding: 10px 12px;
            border: 1px solid #cbd5e1;
            border-radius: 8px;
            background: #ffffff;
            color: #0f172a;
            font-size: 14px;
            font-family: inherit;
            transition: border-color 150ms ease, background-color 150ms ease;
        }

        .answer-input:hover {
            border-color: #94a3b8;
        }

        .answer-input.code-input {
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 13px;
            line-height: 1.45;
        }

        .answer-input.multiline {
            min-height: 82px;
            resize: vertical;
        }

        .answer-input:focus {
            outline: none;
            border-color: #278653;
            background: rgba(241, 250, 243, 0.5);
            box-shadow: none;
        }

        .feedback {
            margin-bottom: 16px;
            padding: 10px 12px;
            border-radius: 8px;
            font-size: 13px;
            font-weight: 500;
            line-height: 1.5;
            display: none;
        }

        .feedback.visible {
            display: block;
        }

        .feedback.success {
            background: #f1faf3;
            color: #1c3b2a;
            border: 1px solid #b3e0c2;
        }

        .feedback.error {
            background: #fef2f2;
            color: #991b1b;
            border: 1px solid #fecaca;
        }

        .feedback.neutral {
            background: #f8fafc;
            color: #334155;
            border: 1px solid #e2e8f0;
        }

        .feedback-reflection {
            margin-top: 6px;
            font-weight: 400;
            color: #334155;
        }

        .btn-primary:disabled,
        .btn-secondary:disabled {
            opacity: 0.6;
            cursor: not-allowed;
        }

        .actions {
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
        }

        .btn-primary,
        .btn-secondary {
            min-height: 38px;
            padding: 9px 16px;
            border-radius: 8px;
            font-size: 13.5px;
            font-weight: 600;
            line-height: 1.25;
            cursor: pointer;
        }

        .btn-primary {
            background: #1c3b2a;
            color: #ffffff;
            border: 1px solid #1c3b2a;
        }

        .btn-secondary {
            background: #ffffff;
            color: #334155;
            border: 1px solid #cbd5e1;
        }

        .btn-primary:focus-visible,
        .btn-secondary:focus-visible {
            outline: 2px solid #1c3b2a;
            outline-offset: 2px;
        }

        @media (max-width: 480px) {
            .modal {
                padding: 20px;
            }
        }
    `;

    // Create modal elements
    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";

    const modal = document.createElement("section");
    modal.className = "modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "dsc-overlay-title");
    modal.tabIndex = -1;

    const metaRow = document.createElement("div");
    metaRow.className = "meta-row";

    if (isValidMicroTask(microTask)) {
        const typeConfig = getTaskTypeConfig(microTask);
        const domainSpan = document.createElement("span");
        domainSpan.className = "meta-domain";
        domainSpan.textContent = microTask.target_domain || "Technical Practice";

        const typeSpan = document.createElement("span");
        typeSpan.textContent = typeConfig.label;

        metaRow.append(domainSpan, document.createTextNode(" · "), typeSpan);

        if (microTask.estimated_duration_sec) {
            const durationSpan = document.createElement("span");
            durationSpan.className = "meta-duration";
            durationSpan.textContent = `~${microTask.estimated_duration_sec}s`;
            metaRow.append(document.createTextNode(" · "), durationSpan);
        }

        const title = document.createElement("h2");
        title.id = "dsc-overlay-title";
        title.textContent = microTask.prompt;

        modal.append(metaRow, title);

        if (typeof microTask.code_snippet === "string" && microTask.code_snippet.trim().length > 0) {
            const codeContainer = document.createElement("div");
            codeContainer.className = "code-container";

            const codeHeader = document.createElement("div");
            codeHeader.className = "code-header";
            codeHeader.textContent = typeConfig.snippetHeading;

            const codeBlock = document.createElement("pre");
            codeBlock.className = "code-block";
            const codeEl = document.createElement("code");
            codeEl.textContent = microTask.code_snippet;
            codeBlock.appendChild(codeEl);

            codeContainer.append(codeHeader, codeBlock);
            modal.appendChild(codeContainer);
        }

        let selectedAnswer = "";
        let answerInput = null;

        if (typeConfig.inputMode === "options") {
            const choicesContainer = document.createElement("div");
            choicesContainer.className = "choices";
            choicesContainer.setAttribute("role", "group");
            choicesContainer.setAttribute("aria-label", typeConfig.inputLabel);

            microTask.options.forEach((optionText) => {
                const choiceBtn = document.createElement("button");
                choiceBtn.type = "button";
                choiceBtn.className = "choice-btn";
                choiceBtn.setAttribute("aria-pressed", "false");
                choiceBtn.textContent = optionText;

                choiceBtn.addEventListener("click", () => {
                    choicesContainer.querySelectorAll(".choice-btn").forEach((btn) => {
                        btn.classList.remove("selected");
                        btn.setAttribute("aria-pressed", "false");
                    });
                    choiceBtn.classList.add("selected");
                    choiceBtn.setAttribute("aria-pressed", "true");
                    selectedAnswer = optionText;
                });

                choicesContainer.appendChild(choiceBtn);
            });

            modal.appendChild(choicesContainer);
        } else {
            const inputGroup = document.createElement("div");
            inputGroup.className = "input-group";

            const label = document.createElement("label");
            label.className = "input-label";
            label.htmlFor = "dsc-answer-input";
            label.textContent = typeConfig.inputLabel;
            inputGroup.appendChild(label);

            if (typeConfig.inputMode === "multiline") {
                answerInput = document.createElement("textarea");
                answerInput.rows = 3;
                answerInput.className = "answer-input code-input multiline";
                answerInput.spellcheck = false;
            } else {
                answerInput = document.createElement("input");
                answerInput.type = "text";
                answerInput.className =
                    typeConfig.inputMode === "code_line"
                        ? "answer-input code-input"
                        : "answer-input";
                if (typeConfig.inputMode === "code_line") {
                    answerInput.spellcheck = false;
                }
            }

            answerInput.id = "dsc-answer-input";
            answerInput.placeholder = typeConfig.placeholder;
            inputGroup.appendChild(answerInput);

            if (typeConfig.inputMode === "multiline") {
                const hint = document.createElement("div");
                hint.className = "input-hint";
                hint.textContent = "Press Ctrl+Enter (or Cmd+Enter) to submit.";
                inputGroup.appendChild(hint);
            }

            modal.appendChild(inputGroup);
        }

        const feedback = document.createElement("div");
        feedback.className = "feedback";
        feedback.setAttribute("role", "status");
        modal.appendChild(feedback);

        const actions = document.createElement("div");
        actions.className = "actions";

        const submitButton = document.createElement("button");
        submitButton.type = "button";
        submitButton.className = "btn-primary";
        submitButton.textContent = "Submit Answer";

        let isCompleted = Boolean(overlayOptions?.postTaskPending);
        let isSubmitting = false;

        const showFeedback = (variant, mainText, extraExplanation = null, reflectionPrompt = null) => {
            feedback.className = `feedback visible ${variant}`;
            feedback.textContent = "";

            const mainPara = document.createElement("div");
            mainPara.textContent = mainText;
            feedback.appendChild(mainPara);

            if (extraExplanation && extraExplanation !== mainText) {
                const expPara = document.createElement("div");
                expPara.className = "feedback-reflection";
                expPara.textContent = extraExplanation;
                feedback.appendChild(expPara);
            }

            if (reflectionPrompt) {
                const refPara = document.createElement("div");
                refPara.className = "feedback-reflection";
                refPara.textContent = `Reflection: ${reflectionPrompt}`;
                feedback.appendChild(refPara);
            }
        };

        const skipButton = document.createElement("button");
        skipButton.type = "button";
        skipButton.className = "btn-secondary";
        skipButton.textContent = "Skip for now";
        skipButton.addEventListener("click", () => {
            reportTaskOutcome("TASK_BYPASSED");
            removeInterventionOverlay();
        });

        const WORKSPACE_CONFIRM_TIMEOUT_MS = 1200;

        const resolveDestination = (rawUri) => {
            if (typeof buildWorkspaceUri === "function") {
                return buildWorkspaceUri(rawUri);
            }
            const trimmed = typeof rawUri === "string" ? rawUri.trim() : "";
            if (!trimmed) {
                return { valid: true, uri: "vscode://", mode: "app_default", error: null };
            }
            if (/^vscode(-insiders)?:\/\//i.test(trimmed)) {
                return { valid: true, uri: trimmed, mode: "app_default", error: null };
            }
            return {
                valid: false,
                uri: null,
                mode: "invalid",
                error: "Malformed VS Code workspace URI."
            };
        };

        const reportWorkspaceTelemetry = ({
            launchId,
            sessionId = null,
            taskId = null,
            shapingWeek = 1,
            workspaceUri,
            launchOutcome,
            failureReason = null,
            initiatedAt,
            resolvedAt = null,
            returnedAt = null
        }) => {
            sendSessionMessage({
                type: "WORKSPACE_LAUNCH_EVENT",
                launchId,
                sessionId,
                taskId,
                shapingWeek,
                targetFeed: feedType,
                workspaceUri,
                launchSource: "post_task_overlay",
                launchOutcome,
                failureReason,
                initiatedAt,
                resolvedAt,
                returnedAt
            });
        };

        const invokeExternalProtocol = (validatedUri) => {
            if (typeof window.__scrollshiftProtocolLauncher === "function") {
                window.__scrollshiftProtocolLauncher(validatedUri);
                return;
            }
            const link = document.createElement("a");
            link.href = validatedUri;
            link.rel = "noopener";
            link.style.display = "none";
            document.body?.appendChild(link);
            link.click();
            link.remove();
        };

        const launchWorkspaceWithObservation = ({
            rawUri,
            shapingWeek,
            sessionId,
            taskId,
            onApparentlyOpened,
            onUnconfirmedOrFailed
        }) => {
            const launchId =
                typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                    ? crypto.randomUUID()
                    : `launch-${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const initiatedAt = new Date().toISOString();
            const destination = resolveDestination(rawUri);

            if (!destination.valid) {
                reportWorkspaceTelemetry({
                    launchId,
                    sessionId,
                    taskId,
                    shapingWeek,
                    workspaceUri: String(rawUri || "invalid://"),
                    launchOutcome: "failed",
                    failureReason: "invalid_workspace_uri",
                    initiatedAt,
                    resolvedAt: initiatedAt
                });
                onUnconfirmedOrFailed({
                    outcome: "failed",
                    message:
                        destination.error ||
                        "The configured VS Code workspace destination isn't valid. Check your Profile setting or try Continue Browsing."
                });
                return;
            }

            reportWorkspaceTelemetry({
                launchId,
                sessionId,
                taskId,
                shapingWeek,
                workspaceUri: destination.uri,
                launchOutcome: "initiated",
                initiatedAt
            });

            let settled = false;
            let timerId = null;

            const cleanupListeners = () => {
                window.removeEventListener("blur", handleBlurOrHide);
                document.removeEventListener("visibilitychange", handleVisibility);
                if (timerId !== null) {
                    clearTimeout(timerId);
                    timerId = null;
                }
            };

            const attachReturnListener = () => {
                const handleReturn = () => {
                    if (document.visibilityState === "hidden") {
                        return;
                    }
                    window.removeEventListener("focus", handleReturn);
                    document.removeEventListener("visibilitychange", handleReturn);
                    reportWorkspaceTelemetry({
                        launchId,
                        sessionId,
                        taskId,
                        shapingWeek,
                        workspaceUri: destination.uri,
                        launchOutcome: "returned_to_browser",
                        initiatedAt,
                        returnedAt: new Date().toISOString()
                    });
                };
                window.addEventListener("focus", handleReturn);
                document.addEventListener("visibilitychange", handleReturn);
            };

            const handleBlurOrHide = () => {
                if (settled) return;
                settled = true;
                cleanupListeners();
                reportWorkspaceTelemetry({
                    launchId,
                    sessionId,
                    taskId,
                    shapingWeek,
                    workspaceUri: destination.uri,
                    launchOutcome: "apparently_opened",
                    initiatedAt,
                    resolvedAt: new Date().toISOString()
                });
                attachReturnListener();
                onApparentlyOpened();
            };

            const handleVisibility = () => {
                if (document.visibilityState === "hidden") {
                    handleBlurOrHide();
                }
            };

            window.addEventListener("blur", handleBlurOrHide);
            document.addEventListener("visibilitychange", handleVisibility);

            timerId = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanupListeners();
                reportWorkspaceTelemetry({
                    launchId,
                    sessionId,
                    taskId,
                    shapingWeek,
                    workspaceUri: destination.uri,
                    launchOutcome: "outcome_unknown",
                    failureReason: "no_focus_change_observed",
                    initiatedAt,
                    resolvedAt: new Date().toISOString()
                });
                onUnconfirmedOrFailed({
                    outcome: "outcome_unknown",
                    message:
                        "Couldn't open VS Code automatically. Make sure Visual Studio Code is installed, then try again."
                });
            }, WORKSPACE_CONFIRM_TIMEOUT_MS);

            try {
                invokeExternalProtocol(destination.uri);
            } catch {
                if (settled) return;
                settled = true;
                cleanupListeners();
                reportWorkspaceTelemetry({
                    launchId,
                    sessionId,
                    taskId,
                    shapingWeek,
                    workspaceUri: destination.uri,
                    launchOutcome: "failed",
                    failureReason: "protocol_invocation_error",
                    initiatedAt,
                    resolvedAt: new Date().toISOString()
                });
                onUnconfirmedOrFailed({
                    outcome: "failed",
                    message:
                        "Couldn't open VS Code automatically. Make sure Visual Studio Code is installed, then try again."
                });
            }
        };

        const getPostTaskRoutingConfig = (week, progressionObj = null) => {
            if (progressionObj?.postTaskRouting && typeof progressionObj.postTaskRouting === "object") {
                return progressionObj.postTaskRouting;
            }
            const w = Math.min(4, Math.max(1, Number(week) || 1));
            if (w === 3) {
                return {
                    primaryAction: "open_vscode",
                    requireWrittenJustification: true,
                    persistChoiceAcrossReload: true,
                    handoffToWorkspace: false
                };
            }
            if (w === 4) {
                return {
                    primaryAction: "workspace_handoff",
                    requireWrittenJustification: false,
                    persistChoiceAcrossReload: false,
                    handoffToWorkspace: true
                };
            }
            return {
                primaryAction: "open_vscode",
                requireWrittenJustification: false,
                persistChoiceAcrossReload: false,
                handoffToWorkspace: false
            };
        };

        const renderPostTaskRouting = ({
            shapingWeek = 1,
            progression = null,
            targetWorkspaceUri = "vscode://",
            sessionId = null,
            taskId = null
        }) => {
            const resolvedWeek = Math.min(4, Math.max(1, Number(shapingWeek) || 1));
            const routing = getPostTaskRoutingConfig(resolvedWeek, progression);
            actions.textContent = "";

            const sendPostTask = (action, justificationText = null, onDone = null) => {
                sendSessionMessage(
                    {
                        type: "POST_TASK_ACTION",
                        sessionId,
                        taskId,
                        action,
                        justificationText
                    },
                    (res) => {
                        if (res && res.ok === false && res.code === "JUSTIFICATION_REQUIRED") {
                            showFeedback("error", res.error || "Please enter a brief written justification.");
                            return;
                        }
                        if (onDone) {
                            onDone(res);
                        }
                    }
                );
            };

            const isWorkspaceHandoff =
                routing.handoffToWorkspace || routing.primaryAction === "workspace_handoff";
            const openVsCodeBtn = document.createElement("button");
            openVsCodeBtn.type = "button";
            openVsCodeBtn.className = "btn-primary";
            openVsCodeBtn.textContent =
                isWorkspaceHandoff ? "Open VS Code Workspace" : "Open VS Code";

            let isLaunchingWorkspace = false;

            openVsCodeBtn.addEventListener("click", () => {
                if (isLaunchingWorkspace) {
                    return;
                }
                isLaunchingWorkspace = true;
                const action = isWorkspaceHandoff ? "workspace_handoff" : "open_vscode";
                openVsCodeBtn.disabled = true;
                openVsCodeBtn.textContent = "Opening VS Code...";
                showFeedback("neutral", "Opening Visual Studio Code...");

                // Start the native protocol launch synchronously within the user gesture,
                // and record the post-task choice without immediately claiming verified success.
                sendPostTask(action);
                launchWorkspaceWithObservation({
                    rawUri: targetWorkspaceUri,
                    shapingWeek: resolvedWeek,
                    sessionId,
                    taskId,
                    onApparentlyOpened: () => {
                        isLaunchingWorkspace = false;
                        activeIntervention = null;
                        removeInterventionOverlay();
                    },
                    onUnconfirmedOrFailed: ({ message }) => {
                        isLaunchingWorkspace = false;
                        openVsCodeBtn.disabled = false;
                        openVsCodeBtn.textContent = "Try Again";
                        showFeedback("error", message);
                    }
                });
            });

            if (routing.requireWrittenJustification) {
                const justificationContainer = document.createElement("div");
                justificationContainer.className = "input-group";
                justificationContainer.style.display = "none";
                justificationContainer.style.width = "100%";
                justificationContainer.style.marginTop = "12px";

                const jLabel = document.createElement("label");
                jLabel.className = "input-label";
                jLabel.htmlFor = "dsc-week3-justification";
                jLabel.textContent = "Written justification (required to continue browsing)";

                const jInput = document.createElement("textarea");
                jInput.id = "dsc-week3-justification";
                jInput.rows = 2;
                jInput.className = "answer-input multiline";
                jInput.placeholder = "Briefly explain why you are continuing to browse instead of opening VS Code...";

                const jError = document.createElement("div");
                jError.className = "input-hint";
                jError.setAttribute("role", "alert");
                jError.style.color = "#991b1b";
                jError.style.display = "none";

                const confirmContinueBtn = document.createElement("button");
                confirmContinueBtn.type = "button";
                confirmContinueBtn.className = "btn-secondary";
                confirmContinueBtn.style.marginTop = "8px";
                confirmContinueBtn.textContent = "Confirm & Continue Browsing";

                confirmContinueBtn.addEventListener("click", () => {
                    const text = jInput.value.trim();
                    if (!text) {
                        jError.textContent = "Please write a brief justification before continuing.";
                        jError.style.display = "block";
                        jInput.focus();
                        return;
                    }
                    jError.style.display = "none";
                    confirmContinueBtn.disabled = true;
                    sendPostTask("continue_browsing", text, () => {
                        activeIntervention = null;
                        removeInterventionOverlay();
                    });
                });

                justificationContainer.append(jLabel, jInput, jError, confirmContinueBtn);

                const continueBtn = document.createElement("button");
                continueBtn.type = "button";
                continueBtn.className = "btn-secondary";
                continueBtn.textContent = "Continue Browsing";
                continueBtn.addEventListener("click", () => {
                    justificationContainer.style.display = "block";
                    continueBtn.style.display = "none";
                    jInput.focus();
                });

                actions.append(openVsCodeBtn, continueBtn, justificationContainer);
                return;
            }

            const continueBtn = document.createElement("button");
            continueBtn.type = "button";
            continueBtn.className = "btn-secondary";
            continueBtn.textContent = "Continue Browsing";
            continueBtn.addEventListener("click", () => {
                continueBtn.disabled = true;
                sendPostTask("continue_browsing", null, () => {
                    activeIntervention = null;
                    removeInterventionOverlay();
                });
            });

            actions.append(openVsCodeBtn, continueBtn);
        };

        const handleSubmit = () => {
            if (isCompleted) {
                removeInterventionOverlay();
                return;
            }
            if (isSubmitting) {
                return;
            }

            const userAnswer = answerInput ? answerInput.value.trim() : selectedAnswer.trim();

            if (!userAnswer) {
                showFeedback("error", "Please select or enter an answer first.");
                return;
            }

            isSubmitting = true;
            submitButton.disabled = true;
            submitButton.textContent = "Checking...";
            showFeedback("neutral", "Checking your answer...");

            const payload = {
                type: "SUBMIT_TASK_ANSWER",
                sessionId: activeIntervention ? activeIntervention.sessionId : null,
                taskId: activeIntervention ? activeIntervention.taskId : microTask.task_id || null,
                submittedAnswer: userAnswer,
                feedType
            };

            sendSessionMessage(payload, (response) => {
                isSubmitting = false;
                submitButton.disabled = false;

                if (!response || response.error) {
                    submitButton.textContent = "Submit Answer";
                    showFeedback(
                        "neutral",
                        "We couldn't verify your answer right now. Please try again or dismiss to continue."
                    );
                    return;
                }

                if (response.hardBlock === true || response.outcome === "hard_blocked") {
                    activeIntervention = null;
                    showHardBlockOverlay(feedType, response.commitment || null);
                    return;
                }

                if (response.isCorrect === true) {
                    isCompleted = true;
                    const resolvedProgression =
                        response.progression || overlayOptions?.progression || null;
                    const resolvedWeek =
                        Number(response.shapingWeek) ||
                        Number(overlayOptions?.shapingWeek) ||
                        1;
                    const resolvedSessionId = activeIntervention ? activeIntervention.sessionId : null;
                    const resolvedTaskId = activeIntervention
                        ? activeIntervention.taskId
                        : microTask.task_id || null;
                    const shouldPersistPostTask = Boolean(
                        resolvedProgression?.postTaskRouting?.persistChoiceAcrossReload ??
                            (resolvedWeek === 3)
                    );
                    if (!shouldPersistPostTask) {
                        activeIntervention = null;
                    }
                    showFeedback(
                        "success",
                        response.feedback || "Correct! Micro-task completed.",
                        response.explanation || null,
                        response.reflectionPrompt || null
                    );
                    if (answerInput) {
                        answerInput.disabled = true;
                    }
                    renderPostTaskRouting({
                        shapingWeek: resolvedWeek,
                        progression: resolvedProgression,
                        targetWorkspaceUri:
                            response.targetWorkspaceUri ||
                            overlayOptions?.preferredWorkspaceUri ||
                            microTask.target_workspace_uri ||
                            "vscode://",
                        sessionId: resolvedSessionId,
                        taskId: resolvedTaskId
                    });
                    return;
                }

                if (response.outcome === "already_resolved") {
                    isCompleted = true;
                    activeIntervention = null;
                    showFeedback(
                        "neutral",
                        response.feedback || "This exercise has already been resolved."
                    );
                    submitButton.textContent = "Continue Browsing";
                    return;
                }

                submitButton.textContent = "Submit Answer";
                if (response.outcome === "uncertain") {
                    showFeedback(
                        "neutral",
                        response.feedback || "Please clarify your answer and try again."
                    );
                } else {
                    showFeedback(
                        "error",
                        response.feedback || "Not quite — try again or dismiss to continue."
                    );
                }
            });
        };

        submitButton.addEventListener("click", handleSubmit);

        if (answerInput) {
            const isTextarea = answerInput.tagName === "TEXTAREA";
            const onAnswerKeydown = (event) => {
                if (event.isComposing) {
                    return;
                }
                if (isTextarea) {
                    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                        event.preventDefault();
                        handleSubmit();
                    }
                } else if (event.key === "Enter") {
                    event.preventDefault();
                    handleSubmit();
                }
            };
            answerInput.scrollShiftKeydown = onAnswerKeydown;
            answerInput.addEventListener("keydown", onAnswerKeydown);
        }

        if (overlayOptions?.postTaskPending) {
            if (answerInput) {
                answerInput.disabled = true;
            }
            const postData = overlayOptions.postTaskData || {};
            showFeedback(
                "success",
                postData.feedback || "Micro-task completed. Choose your next step.",
                postData.explanation || null,
                postData.reflectionPrompt || null
            );
            renderPostTaskRouting({
                shapingWeek: overlayOptions.shapingWeek || 3,
                progression: overlayOptions.progression || null,
                targetWorkspaceUri:
                    postData.targetWorkspaceUri ||
                    overlayOptions?.preferredWorkspaceUri ||
                    microTask.target_workspace_uri ||
                    "vscode://",
                sessionId: activeIntervention ? activeIntervention.sessionId : null,
                taskId: activeIntervention ? activeIntervention.taskId : microTask.task_id || null
            });
        } else {
            actions.append(submitButton, skipButton);
        }
        modal.appendChild(actions);
    } else {
        // Safe fallback: never lock the page if no valid micro-task is available
        const fallbackLabel = document.createElement("span");
        fallbackLabel.className = "meta-domain";
        fallbackLabel.textContent = "ScrollShift";
        metaRow.append(fallbackLabel);

        const title = document.createElement("h2");
        title.id = "dsc-overlay-title";
        title.textContent = "Take a moment to refocus.";

        const message = document.createElement("p");
        message.textContent =
            "No cached micro-task is available right now. " +
            "You can continue browsing or return to your coding workspace.";

        const continueButton = document.createElement("button");
        continueButton.type = "button";
        continueButton.className = "btn-primary";
        continueButton.textContent = "Continue browsing";
        // [Session Mgmt] No task was answered, so this resolves the intervention as dismissed.
        continueButton.addEventListener("click", () => {
            reportTaskOutcome("TASK_DISMISSED");
            removeInterventionOverlay();
        });

        modal.append(metaRow, title, message, continueButton);
    }

    backdrop.appendChild(modal);

    // Attach styles and modal to Shadow DOM
    shadowRoot.append(style, backdrop);

    // Insert host into webpage
    mountOverlay(host);
}

function showReflectionOverlay(feedType, reflectionDecision) {
    if (!reflectionDecision || !reflectionDecision.reflectionId) {
        return;
    }

    const existingHost = document.getElementById(OVERLAY_HOST_ID);
    if (
        existingHost &&
        existingHost.dataset.overlayMode === "reflection" &&
        existingHost.dataset.reflectionId === reflectionDecision.reflectionId
    ) {
        return;
    }

    // Never override an active hard-block or pending micro-task overlay.
    if (
        existingHost &&
        (existingHost.dataset.overlayMode === "hard_block" ||
            existingHost.dataset.overlayMode === "micro_task")
    ) {
        return;
    }

    if (existingHost) {
        existingHost.remove();
    }

    pauseBackgroundMedia();

    const host = document.createElement("div");
    host.id = OVERLAY_HOST_ID;
    host.dataset.feedType = feedType;
    host.dataset.overlayMode = "reflection";
    host.dataset.reflectionId = reflectionDecision.reflectionId;

    host.style.cssText = `
        all: initial;
        position: fixed;
        inset: 0;
        display: block;
        z-index: 2147483647;
    `;

    const shadowRoot = host.attachShadow({ mode: "open" });
    attachOverlayKeyboardGuard(shadowRoot);
    const style = document.createElement("style");
    style.textContent = `
        *, *::before, *::after { box-sizing: border-box; }
        .backdrop {
            position: fixed;
            inset: 0;
            display: grid;
            place-items: center;
            padding: 24px;
            background: rgba(15, 23, 42, 0.76);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
        }
        .card {
            width: min(460px, 100%);
            padding: 28px;
            border-radius: 16px;
            background: #ffffff;
            color: #0f172a;
            border: 1px solid #e2e8f0;
            box-shadow: 0 24px 64px rgba(0, 0, 0, 0.35);
        }
        .eyebrow {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            margin-bottom: 14px;
            font-size: 12px;
            font-weight: 600;
            color: #195a37;
        }
        .pill {
            display: inline-block;
            padding: 4px 10px;
            border-radius: 999px;
            background: #f1faf3;
            border: 1px solid #b3e0c2;
            color: #195a37;
            font-size: 11px;
        }
        .card h2 {
            margin: 0 0 10px;
            font-size: 20px;
            font-weight: 600;
            color: #0f172a;
        }
        .card p {
            margin: 0 0 18px;
            font-size: 14px;
            line-height: 1.55;
            color: #475569;
        }
        .error-text {
            margin: 0 0 12px;
            padding: 8px 10px;
            border-radius: 8px;
            background: #fef2f2;
            color: #b91c1c;
            font-size: 12px;
            display: none;
        }
        .error-text.visible { display: block; }
        .actions {
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
        }
        .btn-primary, .btn-secondary {
            padding: 10px 16px;
            border-radius: 8px;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
        }
        .btn-primary {
            border: none;
            background: #1f6f44;
            color: #ffffff;
        }
        .btn-secondary {
            background: #ffffff;
            color: #334155;
            border: 1px solid #cbd5e1;
        }
        .btn-primary:disabled, .btn-secondary:disabled {
            opacity: 0.6;
            cursor: not-allowed;
        }
    `;

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";

    const card = document.createElement("section");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "dsc-reflection-title");
    card.tabIndex = -1;

    const continuousMin = Math.max(1, Math.round((reflectionDecision.continuousMs || 0) / 60000));
    const requirePivot = Boolean(reflectionDecision.requireTaskPivot);

    const eyebrow = document.createElement("div");
    eyebrow.className = "eyebrow";
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = requirePivot
        ? "Week 4 Check-in • Task Pivot Required"
        : `Scroll Check-in • ${continuousMin} min`;
    const brand = document.createElement("span");
    brand.textContent = "ScrollShift";
    eyebrow.append(pill, brand);

    const title = document.createElement("h2");
    title.id = "dsc-reflection-title";
    title.textContent = requirePivot
        ? "Time to pivot back to focused practice."
        : "Quick check-in: is this browsing still intentional?";

    const body = document.createElement("p");
    body.textContent = requirePivot
        ? `You've been scrolling for ${continuousMin} minutes. In Week 4, switching into a productive micro-task is required before continuing.`
        : `You've spent ${continuousMin} minutes continuously on this feed. Would you like to switch to a quick micro-task, or confirm that continuing is intentional?`;

    const errorBox = document.createElement("div");
    errorBox.className = "error-text";
    errorBox.setAttribute("role", "alert");

    const actions = document.createElement("div");
    actions.className = "actions";

    const submitChoice = (choice, btnToDisable) => {
        if (btnToDisable) btnToDisable.disabled = true;
        sendSessionMessage(
            {
                type: "REFLECTION_RESPONSE",
                reflectionId: reflectionDecision.reflectionId,
                feedType,
                choice
            },
            (res) => {
                if (!res || res.ok === false) {
                    if (btnToDisable) btnToDisable.disabled = false;
                    errorBox.textContent =
                        res?.error || "Could not process check-in response right now.";
                    errorBox.classList.add("visible");
                    return;
                }

                removeInterventionOverlay();
                if (res.showTaskOverlay) {
                    activeIntervention = {
                        sessionId: res.sessionId,
                        taskId: res.task ? res.task.task_id || null : null
                    };
                    showInterventionOverlay(feedType, res.task, {
                        shapingWeek: res.shapingWeek || 1,
                        progression: res.progression || null
                    });
                }
            }
        );
    };

    const pivotBtn = document.createElement("button");
    pivotBtn.type = "button";
    pivotBtn.className = "btn-primary";
    pivotBtn.textContent = requirePivot ? "Start Productive Micro-Task" : "Switch to micro-task";
    pivotBtn.addEventListener("click", () => submitChoice("task_pivot", pivotBtn));
    actions.appendChild(pivotBtn);

    if (!requirePivot) {
        const intentionalBtn = document.createElement("button");
        intentionalBtn.type = "button";
        intentionalBtn.className = "btn-secondary";
        intentionalBtn.textContent = "Yes, browsing is intentional";
        intentionalBtn.addEventListener("click", () =>
            submitChoice("intentional_browsing", intentionalBtn)
        );
        actions.appendChild(intentionalBtn);
    }

    card.append(eyebrow, title, body, errorBox, actions);
    backdrop.appendChild(card);
    shadowRoot.append(style, backdrop);
    mountOverlay(host);
}


// ---------------------------------------------------------------------------
// [Session Mgmt] Targeted feed engagement sessions (content-script side)
//
// This tab only reports facts to the service worker:
//   FEED_ENTERED   - this tab visibly entered a feed (load, reload, SPA entry, tab shown)
//   FEED_HEARTBEAT - this tab is still visibly on a feed (every 30 s, visible tabs only)
//   FEED_EXITED    - this tab left the feed, was hidden, or is unloading
// The service worker owns the session state and decides whether to show an overlay.
// ---------------------------------------------------------------------------

const FEED_HEARTBEAT_INTERVAL_MS = 30 * 1000; // matches SESSION_CONFIG.HEARTBEAT_INTERVAL_MS

let isRegisteredOnFeed = false;   // this tab has told the service worker it is visibly on a feed
let registeredFeedType = null;
let feedHeartbeatTimer = null;
let activeIntervention = null;    // { sessionId, taskId } of the overlay shown in this tab

function sendSessionMessage(message, onResponse) {
    try {
        chrome.runtime.sendMessage(message, (response) => {
            if (chrome.runtime.lastError) {
                console.warn(
                    "[Digital Self-Control] Session message failed:",
                    message.type,
                    chrome.runtime.lastError.message
                );
                if (onResponse) onResponse(null);
                return;
            }

            if (onResponse) onResponse(response);
        });
    } catch (err) {
        // The extension was reloaded or updated and this content script is orphaned.
        console.warn("[Digital Self-Control] Extension context unavailable:", err);
        stopFeedHeartbeat();
        if (onResponse) onResponse(null);
    }
}

// Whether this tab has the user's attention. Feed time is only measured while it does.
let lastAttention = "";

function rememberAttention() {
    const attention = {
        focused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
        overlayOpen: Boolean(document.getElementById(OVERLAY_HOST_ID))
    };
    lastAttention = `${attention.focused}:${attention.overlayOpen}`;
    return attention;
}

function reportFeedAttention() {
    if (!isRegisteredOnFeed) {
        return;
    }
    const previous = lastAttention;
    const attention = rememberAttention();
    if (lastAttention !== previous) {
        sendSessionMessage({ type: "FEED_ATTENTION", ...attention });
    }
}

// Deferred a tick: focus moving into an embedded frame fires "blur" although the page keeps focus.
window.addEventListener("focus", () => setTimeout(reportFeedAttention, 0));
window.addEventListener("blur", () => setTimeout(reportFeedAttention, 0));

function startFeedHeartbeat() {
    if (feedHeartbeatTimer !== null) {
        return;
    }

    feedHeartbeatTimer = setInterval(() => {
        if (!isRegisteredOnFeed) {
            return;
        }

        sendSessionMessage({ type: "FEED_HEARTBEAT", feedType: registeredFeedType, ...rememberAttention() }, (response) => {
            if (!response || !isRegisteredOnFeed) {
                return;
            }

            // Commitment started while user was already browsing this targeted feed.
            if (response.hardBlock === true) {
                activeIntervention = null;
                showHardBlockOverlay(registeredFeedType, response.commitment || null);
                return;
            }

            // Commitment ended while user was on the hard-block screen: transition cleanly to normal rules.
            if (response.hardBlock === false && isHardBlockOverlayActive()) {
                removeInterventionOverlay();
                announceFeedEntry(registeredFeedType);
                return;
            }

            // The service worker no longer knows this tab (e.g. pruned after the computer slept).
            // Re-announce it as an entry so the inactivity / max-duration rules are applied.
            if (response.registered === false) {
                announceFeedEntry(registeredFeedType);
                return;
            }

            if (response.reflectionDecision?.showReflection === true) {
                showReflectionOverlay(registeredFeedType, response.reflectionDecision);
            }
        });
    }, FEED_HEARTBEAT_INTERVAL_MS);
}

function stopFeedHeartbeat() {
    if (feedHeartbeatTimer !== null) {
        clearInterval(feedHeartbeatTimer);
        feedHeartbeatTimer = null;
    }
}

function announceFeedEntry(feedType) {
    sendSessionMessage(
        {
            type: "FEED_ENTERED",
            feedType,
            ...rememberAttention()
        },
        (decision) => applyInterventionDecision(feedType, decision)
    );
}

function applyInterventionDecision(feedType, decision) {
    // Fail safe: if the service worker could not answer, preserve normal browsing.
    if (!decision || decision.error) {
        return;
    }

    // Ignore late answers if the user already left the feed or hid the tab.
    if (!isRegisteredOnFeed || detectTargetFeed(window.location.href) !== feedType) {
        return;
    }

    // Schedule-aware hard-block takes strict priority over normal micro-task interventions.
    if (decision.hardBlock === true || decision.enforcementMode === "hard_block") {
        activeIntervention = null;
        showHardBlockOverlay(feedType, decision.commitment || null);
        return;
    }

    if (isHardBlockOverlayActive()) {
        removeInterventionOverlay();
    }

    if (!decision.showIntervention) {
        // Nothing is pending in the current session, unless a reflection check-in is active.
        activeIntervention = null;
        if (decision.reflectionDecision?.showReflection === true) {
            showReflectionOverlay(feedType, decision.reflectionDecision);
            return;
        }
        removeInterventionOverlay();
        return;
    }

    if (activeIntervention && activeIntervention.sessionId !== decision.sessionId) {
        // The overlay on screen belongs to an expired session.
        removeInterventionOverlay();
    }

    activeIntervention = {
        sessionId: decision.sessionId,
        taskId: decision.task ? decision.task.task_id || null : null
    };

    console.log(
        "[Digital Self-Control] Showing intervention:",
        decision.resumed ? "resumed pending task" : "new session",
        decision.sessionId
    );

    // A null task renders the existing safe fallback (never locks the page).
    showInterventionOverlay(feedType, decision.task, {
        shapingWeek: decision.shapingWeek || 1,
        progression: decision.progression || null,
        preferredWorkspaceUri: decision.preferredWorkspaceUri || null,
        postTaskPending: Boolean(decision.postTaskPending),
        postTaskData: decision.postTaskData || null
    });
}

function reportTaskOutcome(type) {
    if (!activeIntervention) {
        return;
    }

    const { sessionId, taskId } = activeIntervention;
    activeIntervention = null; // report each intervention outcome once

    sendSessionMessage({ type, sessionId, taskId });
}

function reportFeedExit() {
    if (!isRegisteredOnFeed) {
        return;
    }

    isRegisteredOnFeed = false;
    registeredFeedType = null;
    stopFeedHeartbeat();
    sendSessionMessage({ type: "FEED_EXITED" });
}

// Reconcile this tab's feed presence with the service worker.
function syncFeedPresence(feedType = detectTargetFeed(window.location.href)) {
    const isVisible = document.visibilityState === "visible";

    if (feedType && isVisible) {
        if (!isRegisteredOnFeed) {
            isRegisteredOnFeed = true;
            registeredFeedType = feedType;
            startFeedHeartbeat();
            announceFeedEntry(feedType);
        } else {
            // Moving between Shorts / Reels / videos / posts is activity, not a new entry.
            registeredFeedType = feedType;
        }
        return;
    }

    reportFeedExit();
}

// Hidden tab = away from the feed; shown again = a new feed entry (session rules decide).
document.addEventListener("visibilitychange", () => syncFeedPresence());

// Unloading (reload, closing, navigating to another site) counts as leaving the feed.
window.addEventListener("pagehide", reportFeedExit);

// Restored from the back/forward cache: re-announce presence.
window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
        syncFeedPresence();
    }
});

// Handle cross-tab intervention resolution and live schedule enforcement updates.
chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== "string") {
        return;
    }

    if (
        message.type === "INTERVENTION_RESOLVED" &&
        activeIntervention &&
        activeIntervention.sessionId === message.sessionId
    ) {
        activeIntervention = null;
        removeInterventionOverlay();
        return;
    }

    if (message.type === "REFLECTION_RESOLVED") {
        const host = document.getElementById(OVERLAY_HOST_ID);
        if (
            host &&
            host.dataset.overlayMode === "reflection" &&
            (!message.reflectionId || host.dataset.reflectionId === message.reflectionId)
        ) {
            removeInterventionOverlay();
        }
        return;
    }

    if (message.type === "SCHEDULE_ENFORCEMENT_UPDATED" && isRegisteredOnFeed && registeredFeedType) {
        if (message.hardBlock === true) {
            activeIntervention = null;
            showHardBlockOverlay(registeredFeedType, message.commitment || null);
        } else if (isHardBlockOverlayActive()) {
            removeInterventionOverlay();
            announceFeedEntry(registeredFeedType);
        }
    }
});

function checkCurrentPage(){

    const currentURL = window.location.href;

    const feedType = detectTargetFeed(currentURL);

    if (feedType){

        console.log(
            "[Digital Self-Control] Target feed detected: ",
            feedType
        );

    } else {

        console.log (
            "[Digital Self-Control] No targeted feed detected: ",
            currentURL
        );

        removeInterventionOverlay();
    }

    // [Session Mgmt] Whether an overlay appears is now decided by the service worker
    // (replaces the unconditional showInterventionOverlay + TARGET_FEED_DETECTED message).
    syncFeedPresence(feedType);
}

let lastKnownURL = window.location.href;

function handleURLChange() {

    const currentURL = window.location.href;

    if (currentURL === lastKnownURL){
        return;
    }

    lastKnownURL = currentURL;

    console.log(
        "[Digital Self-Control] URL changed:",
        currentURL
    );

    checkCurrentPage();
}

window.addEventListener("popstate", () => {
    console.log(
        "[Digital Self-Control] POPSTATE EVENT:",
        window.location.href
    );

    handleURLChange();
});

window.addEventListener("hashchange", handleURLChange);

function setupSPANavigationListener() {
    // Prefer Chromium's Navigation API to avoid expensive DOM MutationObservers
    if (window.navigation && typeof window.navigation.addEventListener === "function") {
        window.navigation.addEventListener("currententrychange", () => {
            handleURLChange();
        });
        return;
    }

    // Fallback for environments without Navigation API: throttled MutationObserver
    let mutationThrottleTimer = null;
    const pageObserver = new MutationObserver(() => {
        if (mutationThrottleTimer !== null) {
            return;
        }

        mutationThrottleTimer = setTimeout(() => {
            mutationThrottleTimer = null;
            handleURLChange();
        }, 250);
    });

    pageObserver.observe(document.documentElement, {
        childList: true,
        subtree: true
    });
}

setupSPANavigationListener();

checkCurrentPage();