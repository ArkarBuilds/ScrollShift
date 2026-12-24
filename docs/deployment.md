# Deployment notes (not yet performed)

Target: React dashboard on `scrollshift.work`, Express on Render (one instance), Supabase Free. Nothing here has been run against the real services.

## Order

1. Supervisor sign-off (see `pilot-data-protection.md`).
2. Supabase project (choose Singapore). Before real data: enable Row Level Security on every table, or disable the Data API. **The migrations do not do this.**
3. Render web service from `backend/`; run `npm run migrate`.
4. Render static site from `dashboard/`, custom domain `scrollshift.work`.
5. Custom domain `api.scrollshift.work` on the Render web service.
6. Upload a draft to the Chrome Web Store to obtain the permanent extension ID; set `EXTENSION_ORIGINS`.
7. Google OAuth production publishing and verification (see `google-verification-and-store.md`).
8. End-to-end check with your own account, then a backup and restore drill.

## Backend environment

`NODE_ENV=production`, `DATABASE_URL` (session pooler, port 5432; Render has no outbound IPv6), `PG_SSL=true`, `AUTH_TOKEN_SECRET`, `TOKEN_ENCRYPTION_KEY`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=https://api.scrollshift.work/api/auth/google/callback`, `DASHBOARD_URL=https://scrollshift.work`, `CORS_ORIGIN=https://scrollshift.work`, `EXTENSION_ORIGINS`, `REQUIRE_CONSENT=true`, `EXTENSION_TOKEN_TTL_SEC=2592000`, `COMPANION_TOKEN_TTL_SEC=2592000`.

Do not put `?sslmode=` in `DATABASE_URL` without testing: it changes how certificate checking behaves. Verify the TLS connection on the first deploy and keep certificate verification on.

`BACKUP_PASSPHRASE` belongs on your own computer only.

## Dashboard build

`VITE_API_BASE_URL=https://api.scrollshift.work`, and once published, `VITE_CHROME_EXTENSION_URL` and `VITE_VSCODE_VSIX_URL`.

Render static sites ignore `_headers`. Build once, then copy each line of `dist/_headers` into the site's **Headers** settings with path `/*`. Update `connect-src` there if the API origin changes. Add a rewrite of `/*` to `/index.html`, and check `/privacy.html` still serves the notice.

## Extension and VS Code builds

Set `SCROLLSHIFT_API_ORIGIN=https://api.scrollshift.work` and `SCROLLSHIFT_DASHBOARD_ORIGIN=https://scrollshift.work` for the build scripts.

## Free-tier behaviour to expect

- Render sleeps after about 15 minutes idle; the first request can take around a minute and may appear as an error. Clients retry telemetry.
- Rate limits, pairing codes and Google sign-in handoffs are held in memory, so a restart loses them. Keep one instance.
- Supabase Free pauses after about a week without activity.
- The domain is a recurring cost. Chrome Web Store developer registration is a one-time fee.
