import crypto from "node:crypto";

// What the dashboard does: keep the verifier, send its hash when starting a Google flow.
export const VERIFIER = "test-verifier-0123456789-0123456789-0123456789";
export const CHALLENGE = crypto.createHash("sha256").update(VERIFIER).digest("base64url");
export const BOUND = { returnTo: "http://localhost:5173/", challenge: CHALLENGE };
