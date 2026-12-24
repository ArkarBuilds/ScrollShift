# Google OAuth verification and Chrome Web Store listing

Check current Google and Chrome policies before submitting; these notes can go out of date.

## Why a custom domain is required

Verification requires you to prove ownership, in Search Console, of the domains used for the home page, privacy policy and redirect URI. `onrender.com` is shared, so use `scrollshift.work` and `api.scrollshift.work`. A free hosting subdomain is fine for trials in Testing mode, which is limited to listed test users with expiring refresh tokens.

## OAuth consent screen

- App name: ScrollShift. Home page: `https://scrollshift.work`. Privacy policy: `https://scrollshift.work/privacy.html`.
- Sign-in scopes: `openid email profile` (no verification of sensitive scopes needed).
- Calendar connection (separate, optional): `https://www.googleapis.com/auth/calendar.readonly` (sensitive, needs verification).
- Justification draft: "ScrollShift reads the user's calendar list and free/busy times, only after the user chooses Connect Google Calendar, to find free windows for short coding exercises. Event titles and details are not read or stored. The app never writes to the calendar."
- A demo video showing the consent screen and this use is normally required.
- A narrower free/busy plus calendar-list scope pair may satisfy reviewers better. It is not implemented; consider it if Google asks.

## Chrome Web Store (unlisted)

Do not publish until the privacy notice placeholders are filled and approved.

- Single purpose: "Offer short coding exercises when you open a distracting feed, and record how you respond for a research pilot."
- `storage`: sign-in token, cached exercises and records waiting to upload.
- `alarms`: retry uploads and refresh exercises.
- YouTube, TikTok, Instagram, Reddit access: show the exercise prompt and measure time on these four sites only.
- API host access: send and receive the user's own data.
- Dashboard access: let the signed-in dashboard connect the extension.
- Remote code: none.
- Data disclosures: personally identifiable information (email), authentication information, web history (which of the four sites and when), user activity, user-provided content. Certify no sale, no unrelated use, no creditworthiness use.
- Privacy policy URL and Limited Use statement: `/privacy.html`.
- Assets still needed: description, at least one screenshot, 128px icon (present).
