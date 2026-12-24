# Pilot data protection: status and open items

Last updated: 24 December 2026. Matches `dashboard/public/privacy.html`, version `pilot-2026-12-draft1`.

## Decided

- **Project type:** university capstone project for academic assessment at Sunway University. Not intended for external publication.
- **Researcher:** Arkar Kyaw. **Supervisor:** Dr Muhammed Basheer Jasser. Contact: the address shown in the notice.
- **Ethics:** the notice states that formal research ethics approval is not required under the applicable university requirements, and that informed consent is obtained before any research data is collected. The notice does not claim approval or exemption was granted.
- **Consent:** required before any data is collected. Accounts must accept the current notice (checkbox with an 18+ declaration) before they can use protected features.
- **Participation and withdrawal:** voluntary; participants can delete their account at any time from Profile.
- **Export and deletion:** self-service under Profile. Deletion is immediate in the live database.
- **Scope:** 5 to 10 adult volunteers in Malaysia, four weeks.

## Still needs supervisor or university confirmation

1. The ethics statement: confirm that the university's rules do not require ethics approval or an exemption form for this project.
2. Retention: identifiable data deleted 90 days after the pilot ends. Confirm this matches the university's requirements, and who deletes the data and backups, and on what date.
3. Hosting region: the notice says "planned as Singapore". Confirm before deployment, and update the notice if the region differs.
4. Gemini (unpaid tier): participant objectives and submitted answers are sent to Google Gemini, which may use them to improve products and may have human reviewers read them. Confirm this is acceptable, or choose a paid tier (a recurring cost) or stop sending free-text answers to Gemini.
5. Cross-border processing: data is stored and processed outside Malaysia. Confirm this is acceptable under the university's data handling requirements.
6. Withdrawal after analysis: aggregated results produced before withdrawal may not be removable. Confirm this is acceptable.

## Open technical items (not blockers for the notice itself)

- Legacy accounts created before the consent work have no recorded consent. Backend consent enforcement (`REQUIRE_CONSENT`) still applies to them. Decision pending: either accept consent for the single existing tester account, or set `REQUIRE_CONSENT=false` for local development only. Production should keep consent enforced.

## When the notice changes

Change `CONSENT_VERSION` (`dashboard/src/constants/consent.js`), `CURRENT_CONSENT_VERSION` (`backend/src/config/consent.js`) and the version shown in `dashboard/public/privacy.html` together. If participants have already consented to an earlier version, bump the version so they are asked again.

## Backups

Encrypted backups are created with `npm run backup` and restored with `npm run restore`. Deleted accounts are re-deleted on restore. See `backup-and-restore.md` for the procedure and retention handling.
