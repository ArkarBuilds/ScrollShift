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
         path.startsWith("/shorts/")
    ){
        return "YOUTUBE_SHORTS";    
    }

     if (
        (hostname === "tiktok.com" || hostname.endsWith(".tiktok.com")) &&
        (path === "/" || path.startsWith("/foryou") || path.startsWith("/following"))
    ) {
        return "TIKTOK_FEED";
    }

     if (
        (hostname === "instagram.com" || hostname.endsWith(".instagram.com")) &&
        (path.startsWith("/reels") || path.startsWith("/reel/"))
    ) {
        return "INSTAGRAM_REELS";
    }

     if (
        (hostname === "reddit.com" || hostname.endsWith(".reddit.com")) &&
        (path === "/" || path.startsWith("/r/"))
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

function pauseBackgroundMedia() {
    document.querySelectorAll("video, audio").forEach(pauseElement);
    document.addEventListener("play", handleActiveMediaPlay, true);
}

function resumeMediaListeners() {
    document.removeEventListener("play", handleActiveMediaPlay, true);
}

function removeInterventionOverlay() {
    const existingHost = document.getElementById(OVERLAY_HOST_ID);

    if (existingHost) {
        existingHost.remove();
    }

    resumeMediaListeners();
}

function isValidMicroTask(task) {
    return Boolean(
        task &&
        typeof task === "object" &&
        typeof task.prompt === "string" &&
        task.prompt.trim().length > 0
    );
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
            padding: 24px;
            background: rgba(15, 23, 42, 0.84);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
        }

        .card {
            width: min(460px, 100%);
            padding: 32px;
            border-radius: 16px;
            background: #1c3b2a;
            color: #f1faf3;
            border: 1px solid rgba(179, 224, 194, 0.22);
            box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
        }

        .eyebrow {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            margin-bottom: 18px;
            font-size: 12px;
            font-weight: 500;
            color: #b3e0c2;
        }

        .status-pill {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 10px;
            border-radius: 999px;
            background: rgba(241, 250, 243, 0.1);
            border: 1px solid rgba(179, 224, 194, 0.25);
            color: #f1faf3;
            font-size: 11px;
            font-weight: 600;
        }

        .dot {
            width: 6px;
            height: 6px;
            border-radius: 999px;
            background: #4ade80;
            display: inline-block;
        }

        .card h2 {
            margin: 0 0 12px;
            font-size: 22px;
            font-weight: 600;
            line-height: 1.3;
            letter-spacing: -0.01em;
            color: #ffffff;
        }

        .card p {
            margin: 0;
            font-size: 14px;
            line-height: 1.6;
            color: #d7f0df;
        }

        .time-box {
            margin-top: 20px;
            padding: 14px 16px;
            border-radius: 10px;
            background: rgba(18, 40, 28, 0.7);
            border: 1px solid rgba(179, 224, 194, 0.2);
        }

        .time-label {
            font-size: 11px;
            font-weight: 500;
            color: #b3e0c2;
            margin-bottom: 4px;
        }

        .time-value {
            font-size: 17px;
            font-weight: 600;
            color: #ffffff;
            font-variant-numeric: tabular-nums;
        }

        .footnote {
            margin-top: 20px;
            padding-top: 16px;
            border-top: 1px solid rgba(179, 224, 194, 0.16);
            font-size: 12px;
            line-height: 1.5;
            color: #b3e0c2;
        }
    `;

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";

    const card = document.createElement("section");
    card.className = "card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "dsc-hard-block-title");

    const eyebrow = document.createElement("div");
    eyebrow.className = "eyebrow";

    const pill = document.createElement("span");
    pill.className = "status-pill";
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.setAttribute("aria-hidden", "true");
    pill.append(dot, document.createTextNode("Scheduled commitment"));

    const brand = document.createElement("span");
    brand.textContent = "ScrollShift";
    eyebrow.append(pill, brand);

    const title = document.createElement("h2");
    title.id = "dsc-hard-block-title";
    title.textContent = "This time is reserved for your commitment.";

    const body = document.createElement("p");
    body.textContent =
        "Access to distracting feeds is paused during your scheduled commitment so you can stay focused.";

    card.append(eyebrow, title, body);

    if (commitment && typeof commitment.timeRangeLabel === "string" && commitment.timeRangeLabel.trim()) {
        const timeBox = document.createElement("div");
        timeBox.className = "time-box";

        const timeLabel = document.createElement("div");
        timeLabel.className = "time-label";
        timeLabel.textContent = "Protected commitment window";

        const timeValue = document.createElement("div");
        timeValue.className = "time-value";
        timeValue.textContent = commitment.timeRangeLabel;

        timeBox.append(timeLabel, timeValue);
        card.appendChild(timeBox);
    }

    const footnote = document.createElement("div");
    footnote.className = "footnote";
    footnote.textContent =
        commitment?.endTimeLabel
            ? `Access will reopen after ${commitment.endTimeLabel}, or you can close this tab and return to your commitment.`
            : "Access will reopen once your scheduled commitment ends.";
    card.appendChild(footnote);

    backdrop.appendChild(card);
    shadowRoot.append(style, backdrop);
    document.documentElement.appendChild(host);

    // Record display confirmation telemetry via the background service worker.
    sendSessionMessage({
        type: "HARD_BLOCK_DISPLAYED",
        feedType,
        commitment,
        displayed: true
    });
}

function showInterventionOverlay(feedType, microTask = null) {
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
            padding: 20px;
            background: rgba(0, 0, 0, 0.72);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
        }

        .modal {
            width: min(500px, 100%);
            padding: 28px;
            border-radius: 18px;
            background: #f1faf3;
            color: #1c3b2a;
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.35);
        }

        .meta-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            margin-bottom: 14px;
            flex-wrap: wrap;
        }

        .badge {
            display: inline-block;
            padding: 4px 10px;
            border-radius: 999px;
            background: #d7f0df;
            color: #1d6b42;
            font-size: 12px;
            font-weight: 600;
        }

        .platform {
            color: #268653;
            font-size: 12px;
            font-weight: 600;
            text-transform: capitalize;
        }

        .modal h2 {
            margin: 0 0 12px;
            font-size: 20px;
            line-height: 1.35;
        }

        .modal p {
            margin: 0 0 14px;
            font-size: 14px;
            line-height: 1.55;
        }

        .code-block {
            margin: 0 0 16px;
            padding: 12px 14px;
            border-radius: 10px;
            background: #17241d;
            color: #e6f4ea;
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 13px;
            line-height: 1.5;
            overflow-x: auto;
            white-space: pre-wrap;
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
            border: 1.5px solid #b8dfc6;
            border-radius: 8px;
            background: #ffffff;
            color: #1c3b2a;
            font-size: 14px;
            cursor: pointer;
            transition: border-color 0.15s, background-color 0.15s;
        }

        .choice-btn:hover {
            border-color: #278653;
            background: #e9f7ee;
        }

        .choice-btn.selected {
            border-color: #278653;
            background: #d7f0df;
            font-weight: 600;
        }

        .answer-input {
            width: 100%;
            padding: 10px 12px;
            margin-bottom: 16px;
            border: 1.5px solid #b8dfc6;
            border-radius: 8px;
            background: #ffffff;
            color: #1c3b2a;
            font-size: 14px;
        }

        .answer-input:focus {
            outline: none;
            border-color: #278653;
        }

        .feedback {
            margin-bottom: 14px;
            padding: 10px 12px;
            border-radius: 8px;
            font-size: 13px;
            font-weight: 500;
            display: none;
        }

        .feedback.visible {
            display: block;
        }

        .feedback.success {
            background: #d7f0df;
            color: #175c37;
        }

        .feedback.error {
            background: #fef3c7;
            color: #78350f;
            border: 1px solid #fde68a;
        }

        .feedback.neutral {
            background: #f1f5f9;
            color: #334155;
            border: 1px solid #e2e8f0;
        }

        .feedback-reflection {
            margin-top: 6px;
            font-weight: 400;
            color: #1c3b2a;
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
            padding: 11px 18px;
            border: none;
            border-radius: 8px;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
        }

        .btn-primary {
            background: #278653;
            color: #ffffff;
        }

        .btn-secondary {
            background: transparent;
            color: #234b35;
            border: 1.5px solid #b8dfc6;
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

    const metaRow = document.createElement("div");
    metaRow.className = "meta-row";

    const platform = document.createElement("span");
    platform.className = "platform";
    platform.textContent = "Detected: " + feedType.replace(/_/g, " ").toLowerCase();

    if (isValidMicroTask(microTask)) {
        const badge = document.createElement("span");
        badge.className = "badge";
        const domain = microTask.target_domain || "Technical Practice";
        const duration = microTask.estimated_duration_sec
            ? ` • ${microTask.estimated_duration_sec}s`
            : "";
        badge.textContent = `${domain}${duration}`;
        metaRow.append(badge, platform);

        const title = document.createElement("h2");
        title.id = "dsc-overlay-title";
        title.textContent = microTask.prompt;

        modal.append(metaRow, title);

        if (typeof microTask.code_snippet === "string" && microTask.code_snippet.trim().length > 0) {
            const codeBlock = document.createElement("pre");
            codeBlock.className = "code-block";
            const codeEl = document.createElement("code");
            codeEl.textContent = microTask.code_snippet;
            codeBlock.appendChild(codeEl);
            modal.appendChild(codeBlock);
        }

        let selectedAnswer = "";
        let answerInput = null;

        if (Array.isArray(microTask.options) && microTask.options.length > 0) {
            const choicesContainer = document.createElement("div");
            choicesContainer.className = "choices";

            microTask.options.forEach((optionText) => {
                const choiceBtn = document.createElement("button");
                choiceBtn.type = "button";
                choiceBtn.className = "choice-btn";
                choiceBtn.textContent = optionText;

                choiceBtn.addEventListener("click", () => {
                    choicesContainer.querySelectorAll(".choice-btn").forEach((btn) => {
                        btn.classList.remove("selected");
                    });
                    choiceBtn.classList.add("selected");
                    selectedAnswer = optionText;
                });

                choicesContainer.appendChild(choiceBtn);
            });

            modal.appendChild(choicesContainer);
        } else {
            answerInput = document.createElement("input");
            answerInput.type = "text";
            answerInput.className = "answer-input";
            answerInput.placeholder = "Enter your answer...";
            modal.appendChild(answerInput);
        }

        const feedback = document.createElement("div");
        feedback.className = "feedback";
        modal.appendChild(feedback);

        const actions = document.createElement("div");
        actions.className = "actions";

        const submitButton = document.createElement("button");
        submitButton.type = "button";
        submitButton.className = "btn-primary";
        submitButton.textContent = "Submit Answer";

        const dismissButton = document.createElement("button");
        dismissButton.type = "button";
        dismissButton.className = "btn-secondary";
        dismissButton.textContent = "Dismiss";
        // [Session Mgmt] Record dismissal as its own outcome (never as a completion).
        dismissButton.addEventListener("click", () => {
            reportTaskOutcome("TASK_DISMISSED");
            removeInterventionOverlay();
        });

        let isCompleted = false;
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

                if (response.isCorrect === true) {
                    isCompleted = true;
                    activeIntervention = null;
                    showFeedback(
                        "success",
                        response.feedback || "Correct! Micro-task completed.",
                        response.explanation || null,
                        response.reflectionPrompt || null
                    );
                    submitButton.textContent = "Continue Browsing";
                    if (answerInput) {
                        answerInput.disabled = true;
                    }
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
            answerInput.addEventListener("keydown", (event) => {
                if (event.key === "Enter") {
                    handleSubmit();
                }
            });
        }

        actions.append(submitButton, dismissButton);
        modal.appendChild(actions);
    } else {
        // Safe fallback: never lock the page if no valid micro-task is available
        metaRow.append(platform);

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
    document.documentElement.appendChild(host);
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

function startFeedHeartbeat() {
    if (feedHeartbeatTimer !== null) {
        return;
    }

    feedHeartbeatTimer = setInterval(() => {
        if (!isRegisteredOnFeed) {
            return;
        }

        sendSessionMessage({ type: "FEED_HEARTBEAT", feedType: registeredFeedType }, (response) => {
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
            feedType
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
        // Nothing is pending in the current session: clear any obsolete overlay in this tab.
        activeIntervention = null;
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
    showInterventionOverlay(feedType, decision.task);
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