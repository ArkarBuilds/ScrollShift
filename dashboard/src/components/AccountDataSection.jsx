import React, { useState } from "react";

const BUTTON_CLASS =
    "rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-400 disabled:opacity-50";

function downloadJson(data) {
    const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "scrollshift-data.json";
    link.click();
    URL.revokeObjectURL(url);
}

export function AccountDataSection({ api, user, onAccountDeleted }) {
    const [confirming, setConfirming] = useState(false);
    const [confirmation, setConfirmation] = useState("");
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");

    const usesPassword = Boolean(user.hasPassword);

    const handleExport = async () => {
        setBusy("export");
        setError("");
        try {
            downloadJson(await api.exportMyData());
        } catch (err) {
            setError(err?.message || "Could not export your data. Please try again.");
        } finally {
            setBusy("");
        }
    };

    const handleDelete = async (event) => {
        event.preventDefault();
        if (!confirmation) {
            setError(usesPassword ? "Enter your password." : "Enter your account email.");
            return;
        }
        setBusy("delete");
        setError("");
        try {
            const res = await api.deleteMyAccount(
                usesPassword ? { password: confirmation } : { confirmEmail: confirmation.trim() }
            );
            onAccountDeleted(res.userId);
        } catch (err) {
            setError(err?.message || "Could not delete your account. Please try again.");
            setBusy("");
        }
    };

    return (
        <section aria-labelledby="account-data-heading" className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
            <div>
                <h2 id="account-data-heading" className="text-base font-semibold text-slate-900">
                    Your data
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                    Download a copy of your data, or withdraw from the study and delete your account.{" "}
                    <a href="/privacy.html" target="_blank" rel="noreferrer" className="underline underline-offset-4">
                        Privacy notice
                    </a>
                </p>
            </div>

            <div className="flex flex-wrap gap-3">
                <button type="button" onClick={handleExport} disabled={Boolean(busy)} className={BUTTON_CLASS}>
                    {busy === "export" ? "Preparing..." : "Download my data"}
                </button>
                {!confirming && (
                    <button type="button" onClick={() => setConfirming(true)} className={BUTTON_CLASS}>
                        Delete my account
                    </button>
                )}
            </div>

            {confirming && (
                <form onSubmit={handleDelete} className="space-y-2.5 rounded-lg border border-red-200 bg-red-50/40 p-4">
                    <p className="text-xs text-slate-700">
                        This permanently deletes your account, practice history and activity records. It
                        cannot be undone. Download your data first if you want a copy.
                    </p>
                    <label htmlFor="delete-confirmation" className="block text-xs font-medium text-slate-800">
                        {usesPassword ? "Your password" : `Type ${user.email} to confirm`}
                    </label>
                    <input
                        id="delete-confirmation"
                        type={usesPassword ? "password" : "email"}
                        autoComplete="off"
                        value={confirmation}
                        onChange={(e) => setConfirmation(e.target.value)}
                        className="w-full max-w-sm rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    />
                    <div className="flex flex-wrap gap-3">
                        <button
                            type="submit"
                            disabled={Boolean(busy)}
                            className="rounded-lg bg-red-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-red-800 disabled:opacity-50"
                        >
                            {busy === "delete" ? "Deleting..." : "Permanently delete account"}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setConfirming(false);
                                setConfirmation("");
                                setError("");
                            }}
                            className={BUTTON_CLASS}
                        >
                            Cancel
                        </button>
                    </div>
                </form>
            )}

            {error && (
                <p role="alert" className="text-xs text-red-600">
                    {error}
                </p>
            )}
        </section>
    );
}
