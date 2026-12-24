# Database backup and restore (Supabase Free)

Supabase Free has no automatic backups and pauses inactive projects. These scripts need no paid service or extra tools.

## Back up

Run from your own computer, in `backend/`, with these set in the shell (not on the server, and not committed):

| Variable | Value |
|---|---|
| `DATABASE_URL` | Supabase **session pooler** string (port 5432) |
| `PG_SSL` | `true` |
| `BACKUP_PASSPHRASE` | 16+ characters, stored in a password manager |
| `BACKUP_DIR` | A folder outside the repository (default `backups/`, which is git-ignored) |

```
npm run backup
```

The script reads every table in one snapshot, writes an AES-256-GCM encrypted `.ssbk` file and decrypts it again to check it. Losing the passphrase means losing the backup.

`TOKEN_ENCRYPTION_KEY` is not in the backup. Keep it in the password manager too, or connected Calendars must be reconnected after a restore.

## Schedule

Weekly at minimum, daily during the four-week pilot. On Windows: Task Scheduler, "Create Basic Task", run `cmd /c npm run backup` with "Start in" set to `backend`. The variables must be set for that user account. Keep a second copy somewhere your university permits.

## Restore

Only into a **new, empty** database; the script refuses otherwise and applies all or nothing.

1. Create the new Supabase project.
2. Point `DATABASE_URL` at it and run `npm run migrate`.
3. Find accounts deleted since the backup was taken: `SELECT user_id FROM deletion_log WHERE deleted_at > '<backup time>';` on the old database, or the `[Account] Deleted account <id>` lines in the Render logs.
4. `npm run restore -- <file.ssbk> <deleted user id> <deleted user id> ...`
5. Point the backend at the new database and check `/api/health`.

If the old database and the logs are both gone, you cannot know who deleted since the backup. Note each deletion somewhere outside the database during the pilot (Render keeps logs only briefly).

## Practise once before inviting testers

Back up, restore into a local empty database, and compare the row counts the backup printed. The automated test covers this against PGlite only, not against Supabase.

## Retention

Destroy backup files no later than the retention date (proposed: 90 days after the pilot ends, pending supervisor confirmation).
