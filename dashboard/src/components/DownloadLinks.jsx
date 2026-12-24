import React from "react";

const LINK_CLASS =
    "rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-400";

/** Shows only the install links the deployment has configured. */
export function DownloadLinks() {
    const chromeUrl = import.meta.env.VITE_CHROME_EXTENSION_URL;
    const vsixUrl = import.meta.env.VITE_VSCODE_VSIX_URL;
    if (!chromeUrl && !vsixUrl) return null;

    return (
        <div className="flex flex-wrap items-center gap-3">
            {chromeUrl && (
                <a href={chromeUrl} target="_blank" rel="noreferrer" className={LINK_CLASS}>
                    Install the Chrome extension
                </a>
            )}
            {vsixUrl && (
                <a href={vsixUrl} target="_blank" rel="noreferrer" className={LINK_CLASS}>
                    Download the VS Code companion
                </a>
            )}
        </div>
    );
}
