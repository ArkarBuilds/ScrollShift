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

function removeInterventionOverlay() {
    const existingHost = document.getElementById(OVERLAY_HOST_ID);

    if (existingHost) {
        existingHost.remove();
    }
}

function showInterventionOverlay(feedType) {

    // Prevent duplicate overlays
    const existingHost = document.getElementById(OVERLAY_HOST_ID);

    if (existingHost && existingHost.dataset.feedType === feedType) {
        return;
    }

    if (existingHost) {
        existingHost.remove();
    }

    // Create the Shadow DOM host
    const host = document.createElement("div");

    host.id = OVERLAY_HOST_ID;
    host.dataset.feedType = feedType;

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
            background: rgba(0, 0, 0, 0.65);
            font-family: Arial, sans-serif;
        }

        .modal {
            width: min(440px, 100%);
            padding: 30px;
            border-radius: 18px;
            background: #f1faf3;
            color: #234b35;
            box-shadow: 0 20px 60px rgba(0,0,0,0.3);
        }

        .modal h2 {
            margin: 0 0 14px;
            font-size: 25px;
        }

        .modal p {
            font-size: 15px;
            line-height: 1.6;
        }

        .platform {
            color: #268653;
            font-weight: bold;
        }

        .modal button {
            padding: 12px 20px;
            border: none;
            border-radius: 8px;
            background: #278653;
            color: white;
            font-size: 14px;
            cursor: pointer;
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

    const title = document.createElement("h2");
    title.id = "dsc-overlay-title";
    title.textContent = "Take a moment to refocus.";

    const message = document.createElement("p");
    message.textContent =
        "You've entered a potentially distracting feed. " +
        "Let's take a short break and work on your technical skills.";

    const platform = document.createElement("p");
    platform.className = "platform";
    platform.textContent =
        "Detected: " + feedType.replace(/_/g, " ").toLowerCase();

    const closeButton = document.createElement("button");
    closeButton.textContent = "Close preview";

    closeButton.addEventListener("click", removeInterventionOverlay);

    // Assemble modal
    modal.append(title, message, platform, closeButton);
    backdrop.appendChild(modal);

    // Attach styles and modal to Shadow DOM
    shadowRoot.append(style, backdrop);

    // Insert host into webpage
    document.documentElement.appendChild(host);
}


function checkCurrentPage(){

    const currentURL = window.location.href;

    const feedType = detectTargetFeed(currentURL);

    if (feedType){

        console.log(
            "[Digital Self-Control] Target feed detected: ",
            feedType
        );

        chrome.runtime.sendMessage({
            type: "TARGET_FEED_DETECTED",
            feedType: feedType,
            url: currentURL
        })

    } else {

        console.log (
            "[Digital Self-Control] No targeted feed detected: ",
            currentURL
        );
    }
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

window.addEventListener("popstate", (event) => {

    console.log(
        "[Digital Self-Control] POPSTATE EVENT:",
        window.location.href
    );

    handleURLChange();

});

// Detect DOM changes caused by SPA navigation
const pageObserver = new MutationObserver(() =>{
    handleURLChange();
})

pageObserver.observe(document.documentElement, {
    childList: true,
    subtree: true
})

checkCurrentPage();