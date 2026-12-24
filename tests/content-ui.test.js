const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createMockElement(tagName) {
    const el = {
        tagName: String(tagName).toUpperCase(),
        id: "",
        className: "",
        textContent: "",
        type: "",
        value: "",
        disabled: false,
        rows: 0,
        placeholder: "",
        htmlFor: "",
        style: {},
        dataset: {},
        children: [],
        listeners: {},
        shadowRoot: null,
        appendChild(child) {
            this.children.push(child);
            return child;
        },
        append(...nodes) {
            for (const node of nodes) {
                this.children.push(node);
            }
        },
        addEventListener(type, fn) {
            if (!this.listeners[type]) {
                this.listeners[type] = [];
            }
            this.listeners[type].push(fn);
        },
        setAttribute() {},
        getAttribute() {
            return null;
        },
        click() {
            for (const fn of this.listeners.click || []) {
                fn({ type: "click", preventDefault() {} });
            }
        },
        focus() {},
        remove() {
            this.removed = true;
        },
        attachShadow() {
            this.shadowRoot = createMockElement("shadow-root");
            return this.shadowRoot;
        }
    };
    return el;
}

function findAll(root, predicate, out = []) {
    if (!root || typeof root !== "object") {
        return out;
    }
    if (predicate(root)) {
        out.push(root);
    }
    for (const child of root.children || []) {
        findAll(child, predicate, out);
    }
    if (root.shadowRoot) {
        findAll(root.shadowRoot, predicate, out);
    }
    return out;
}

function loadContentScript({ onMessage } = {}) {
    const sentMessages = [];
    const docEl = createMockElement("html");
    const byId = new Map();

    const document = {
        visibilityState: "visible",
        documentElement: docEl,
        createElement(tag) {
            return createMockElement(tag);
        },
        createElementNS(_ns, tag) {
            return createMockElement(tag);
        },
        createTextNode(text) {
            return { nodeType: 3, textContent: String(text) };
        },
        getElementById(id) {
            return byId.get(id) || findAll(docEl, (n) => n.id === id)[0] || null;
        },
        querySelectorAll() {
            return [];
        },
        addEventListener() {},
        removeEventListener() {}
    };

    const window = {
        location: { href: "https://www.youtube.com/shorts/abc123" },
        addEventListener() {},
        open() {
            return null;
        }
    };

    const chrome = {
        runtime: {
            lastError: null,
            sendMessage(message, callback) {
                sentMessages.push(message);
                const reply = onMessage ? onMessage(message) : { accepted: true };
                if (typeof callback === "function") {
                    callback(reply);
                }
            },
            onMessage: {
                addListener() {}
            }
        }
    };

    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        window,
        document,
        chrome,
        URL,
        MutationObserver: class {
            observe() {}
        },
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval() {},
        buildWorkspaceUri: (raw) => ({ valid: true, uri: raw || "vscode://", mode: "app_default", error: null })
    };

    const source = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
    vm.runInNewContext(source, sandbox, { filename: "content.js" });
    return { sandbox, document, docEl, sentMessages };
}

test("intervention overlay displays exactly two buttons (Submit Answer and Skip for now) and Skip sends one TASK_BYPASSED event", () => {
    const { sandbox, docEl, sentMessages } = loadContentScript({
        onMessage(msg) {
            if (msg.type === "FEED_ENTERED") {
                return {
                    showIntervention: true,
                    sessionId: "sess-1",
                    shapingWeek: 1,
                    task: {
                        task_id: "task-1",
                        target_domain: "Backend Development",
                        task_type: "code_reading",
                        estimated_duration_sec: 30,
                        prompt: "What does this route extract?",
                        code_snippet: "@app.route('/items/<item_id>')"
                    }
                };
            }
            return { accepted: true };
        }
    });

    // syncFeedPresence() runs on content-script initialization for youtube.com/shorts/
    const buttons = findAll(docEl, (node) => node.tagName === "BUTTON");
    assert.deepEqual(
        buttons.map((b) => b.textContent),
        ["Submit Answer", "Skip for now"]
    );

    const skipBtn = buttons.find((b) => b.textContent === "Skip for now");
    skipBtn.click();

    const outcomeMessages = sentMessages.filter(
        (m) => m.type === "TASK_BYPASSED" || m.type === "TASK_DISMISSED" || m.type === "TASK_COMPLETED"
    );
    assert.equal(outcomeMessages.length, 1);
    assert.equal(outcomeMessages[0].type, "TASK_BYPASSED");
    assert.equal(outcomeMessages[0].sessionId, "sess-1");
    assert.equal(outcomeMessages[0].taskId, "task-1");
});

test("Submit Answer still evaluates and renders Week 3 post-task routing with written justification", () => {
    const { sandbox, docEl, sentMessages } = loadContentScript({
        onMessage(msg) {
            if (msg.type === "SUBMIT_TASK_ANSWER") {
                return {
                    isCorrect: true,
                    outcome: "correct",
                    shapingWeek: 3,
                    feedback: "Correct!",
                    progression: {
                        week: 3,
                        postTaskRouting: {
                            allowContinueBrowsing: true,
                            requireWrittenJustification: true,
                            persistChoiceAcrossReload: true
                        }
                    }
                };
            }
            return { ok: true, accepted: true };
        }
    });

    sandbox.showInterventionOverlay(
        "YOUTUBE_SHORTS",
        {
            task_id: "task-w3",
            target_domain: "Backend Development",
            task_type: "concept_recall",
            estimated_duration_sec: 30,
            prompt: "What does HTTP 201 mean?"
        },
        {
            sessionId: "sess-w3",
            shapingWeek: 3
        }
    );

    const input = findAll(docEl, (node) => node.id === "dsc-answer-input")[0];
    input.value = "Created";

    const submitBtn = findAll(docEl, (node) => node.tagName === "BUTTON" && node.textContent === "Submit Answer")[0];
    submitBtn.click();

    const submitMsg = sentMessages.find((m) => m.type === "SUBMIT_TASK_ANSWER");
    assert.ok(submitMsg);
    assert.equal(submitMsg.submittedAnswer, "Created");

    const postButtons = findAll(docEl, (node) => node.tagName === "BUTTON").map((b) => b.textContent);
    assert.ok(postButtons.includes("Open VS Code"));
    assert.ok(postButtons.includes("Continue Browsing"));
    assert.ok(postButtons.includes("Confirm & Continue Browsing"));
});

test("all 7 task types render with consistent metadata, two-button actions, and responsive overflow-safe styles", () => {
    const taskTypes = [
        { task_type: "multiple_choice", options: ["A", "B", "C"], code_snippet: "const x = 1;" },
        { task_type: "concept_recall", code_snippet: "let y = 2;" },
        { task_type: "code_reading", code_snippet: "function add(a, b) { return a + b; }\n".repeat(25) },
        { task_type: "output_prediction", code_snippet: "console.log([1, 2].map(x => x * 2));" },
        { task_type: "fill_in_blank", code_snippet: "____ name = 'ScrollShift';" },
        { task_type: "bug_fix", code_snippet: "if (x = 1) { return true; }" },
        { task_type: "logic_exercise", code_snippet: "true && false || true" }
    ];

    for (const spec of taskTypes) {
        const { sandbox, docEl } = loadContentScript();
        sandbox.showInterventionOverlay(
            "YOUTUBE_SHORTS",
            {
                task_id: `task-${spec.task_type}`,
                target_domain: "JavaScript",
                estimated_duration_sec: 30,
                prompt: `Prompt for ${spec.task_type}`,
                ...spec
            },
            { sessionId: `sess-${spec.task_type}`, shapingWeek: 1 }
        );

        const buttons = findAll(docEl, (n) => n.tagName === "BUTTON").map((b) => b.textContent);
        if (spec.options) {
            assert.deepEqual(buttons.slice(-2), ["Submit Answer", "Skip for now"]);
            assert.equal(buttons.length, spec.options.length + 2);
        } else {
            assert.deepEqual(buttons, ["Submit Answer", "Skip for now"]);
        }

        const styleEl = findAll(docEl, (n) => n.tagName === "STYLE")[0];
        assert.ok(styleEl.textContent.includes("max-height: calc(100vh - 32px)"));
        assert.ok(styleEl.textContent.includes("background: #1c3b2a"));
        assert.ok(styleEl.textContent.includes("@media (max-width: 480px)"));
        assert.equal(styleEl.textContent.includes("Detected:"), false);
    }
});

test("hard-block overlay renders BrandPanel grain texture, simplified hierarchy, and commitment window without removed badges or reopen footnote", () => {
    const { sandbox, docEl, sentMessages } = loadContentScript();

    sandbox.showHardBlockOverlay("YOUTUBE_SHORTS", {
        eventId: "evt-1",
        timeRangeLabel: "3:10 PM – 5:10 PM",
        endTimeLabel: "5:10 PM"
    });

    const allNodes = findAll(docEl, () => true);
    const allText = allNodes.map((n) => n.textContent || "").join(" ");

    assert.ok(allText.includes("This time is reserved for your commitment."));
    assert.ok(
        allText.includes(
            "Access to distracting feeds is paused during your scheduled commitment so you can stay focused."
        )
    );
    assert.ok(allText.includes("Protected commitment window"));
    assert.ok(allText.includes("3:10 PM – 5:10 PM"));

    assert.equal(allText.includes("Scheduled commitment"), false);
    assert.equal(allText.includes("ScrollShift"), false);
    assert.equal(allText.includes("Access will reopen after"), false);

    assert.ok(allNodes.some((n) => n.tagName === "FETURBULENCE"));
    assert.ok(sentMessages.some((m) => m.type === "HARD_BLOCK_DISPLAYED"));
});

test("overlay isolates keyboard events from host-page shortcuts so typing 'b' and other keys works while keeping Enter submit", () => {
    const { sandbox, docEl, sentMessages } = loadContentScript({
        onMessage: (msg) => {
            if (msg.type === "SUBMIT_TASK_ANSWER") {
                return { ok: true, isCorrect: true, outcome: "correct", feedback: "Nice!" };
            }
            return { accepted: true };
        }
    });

    sandbox.showInterventionOverlay(
        "YOUTUBE_SHORTS",
        {
            task_id: "task-kbd-1",
            target_domain: "JavaScript",
            task_type: "concept_recall",
            estimated_duration_sec: 20,
            prompt: "What keyword declares a block-scoped variable?"
        },
        { sessionId: "sess-kbd-1", shapingWeek: 1 }
    );

    const host = findAll(docEl, (n) => n.id === "unified-self-control-overlay")[0];
    assert.ok(host && host.shadowRoot);
    const answerInput = findAll(docEl, (n) => n.id === "dsc-answer-input")[0];
    assert.ok(answerInput);

    // Simulate typing 'b' inside the answer input: default action must NOT be prevented,
    // and propagation out of the Shadow DOM to host-page shortcut listeners must be stopped.
    for (const type of ["keydown", "keypress", "keyup"]) {
        let prevented = false;
        let stopped = false;
        const event = {
            type,
            key: "b",
            ctrlKey: false,
            metaKey: false,
            isComposing: false,
            preventDefault() {
                prevented = true;
            },
            stopPropagation() {
                stopped = true;
            }
        };

        for (const fn of answerInput.listeners[type] || []) {
            fn(event);
        }
        for (const fn of host.shadowRoot.listeners[type] || []) {
            fn(event);
        }

        assert.equal(prevented, false, `'b' ${type} must not call preventDefault`);
        assert.equal(stopped, true, `'b' ${type} must stopPropagation at shadowRoot`);
    }

    // Pressing Enter inside single-line answer input still submits the answer
    answerInput.value = "boolean";
    let enterPrevented = false;
    let enterStopped = false;
    const enterEvent = {
        type: "keydown",
        key: "Enter",
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        preventDefault() {
            enterPrevented = true;
        },
        stopPropagation() {
            enterStopped = true;
        }
    };
    for (const fn of answerInput.listeners.keydown || []) {
        fn(enterEvent);
    }
    for (const fn of host.shadowRoot.listeners.keydown || []) {
        fn(enterEvent);
    }

    assert.equal(enterPrevented, true);
    assert.equal(enterStopped, true);
    assert.ok(sentMessages.some((m) => m.type === "SUBMIT_TASK_ANSWER" && m.submittedAnswer === "boolean"));
});
