
chrome.runtime.onInstalled.addListener(() => {
    console.log("Unified Digital Self-Control installed!");
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

    console.log("[Background] Received message:", message);
    
    if (message.type === "TARGET_FEED_DETECTED") {

        console.log(
            "[Background] Target feed detected:", 
            message.feedType
        );

        console.log(
            "[Background] URL:",
            message.url
        );

        sendResponse({
            received: true,
            feedType: message.feedType
        });
    }

});