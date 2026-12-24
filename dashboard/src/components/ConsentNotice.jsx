import React, { useState } from "react";
import { CONSENT_VERSION, PRIVACY_NOTICE_PATH } from "../constants/consent.js";

/** Prominent in-product disclosure shown before any consent is recorded. */
export function ConsentDisclosure({ checked, onChange, error }) {
    return (
        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2.5 text-xs leading-relaxed text-slate-600">
            <p className="font-semibold text-slate-800">What ScrollShift records</p>
            <ul className="list-disc list-inside space-y-1">
                <li>
                    When you open a feed on YouTube, TikTok, Instagram or Reddit: which site, when,
                    how long you stayed and what you did with the exercise. Full web addresses are not recorded.
                </li>
                <li>How long you practise and code. VS Code tracking records time only, never your code.</li>
                <li>
                    Your profile and answers. Exercise requests and some answers are processed by
                    Google Gemini, which may use and review them to improve Google products. Do not
                    enter personal information in them.
                </li>
                <li>Google Calendar busy times, only if you choose to connect it. Signing in with Google does not.</li>
            </ul>
            <p>
                This is a voluntary research pilot. You can withdraw, download your data or delete your
                account at any time.{" "}
                <a
                    href={PRIVACY_NOTICE_PATH}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-forest-700 underline underline-offset-4"
                >
                    Read the full privacy notice
                </a>
                .
            </p>
            <label className="flex items-start gap-2 text-slate-800">
                <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => onChange(e.target.checked)}
                    className="mt-0.5"
                />
                <span>
                    I am 18 or older, I have read the privacy notice, and I agree to take part and to this
                    data being collected.
                </span>
            </label>
            {error && (
                <p role="alert" className="text-red-600">
                    {error}
                </p>
            )}
        </div>
    );
}

/** Blocks the app for signed-in accounts that have not accepted the current notice. */
export function ConsentGate({ api, onAccepted, onSignOut }) {
    const [agreed, setAgreed] = useState(false);
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);

    const submit = async (event) => {
        event.preventDefault();
        if (!agreed) {
            setError("Tick the box to take part, or sign out.");
            return;
        }
        setSaving(true);
        setError("");
        try {
            await api.acceptConsent(CONSENT_VERSION);
            onAccepted(CONSENT_VERSION);
        } catch (err) {
            setError(err?.message || "Could not record your consent. Please try again.");
            setSaving(false);
        }
    };

    return (
        <main className="min-h-screen flex items-center justify-center bg-slate-50 px-4 py-10">
            <form onSubmit={submit} className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 space-y-4">
                <h1 className="text-lg font-semibold text-slate-900">Before you continue</h1>
                <ConsentDisclosure checked={agreed} onChange={setAgreed} error={error} />
                <div className="flex flex-wrap items-center gap-3">
                    <button
                        type="submit"
                        disabled={saving}
                        className="rounded-lg bg-forest-800 px-4 py-2.5 text-sm font-medium text-white hover:bg-forest-900 disabled:opacity-50"
                    >
                        {saving ? "Saving..." : "Agree and continue"}
                    </button>
                    <button type="button" onClick={onSignOut} className="text-sm text-slate-600 hover:underline">
                        Sign out
                    </button>
                </div>
            </form>
        </main>
    );
}
