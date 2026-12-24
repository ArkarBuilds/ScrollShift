// Ties a Google round trip to the browser tab that started it: the verifier stays in
// sessionStorage and only its SHA-256 challenge is sent when the flow begins.
const VERIFIER_KEY = "scrollshift_google_verifier";

function base64Url(bytes) {
    return btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

export async function createGoogleChallenge() {
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    sessionStorage.setItem(VERIFIER_KEY, verifier);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return base64Url(new Uint8Array(digest));
}

export function takeGoogleVerifier() {
    const verifier = sessionStorage.getItem(VERIFIER_KEY);
    sessionStorage.removeItem(VERIFIER_KEY);
    return verifier || "";
}
