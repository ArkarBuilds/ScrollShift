import { withTransaction } from "../config/database.js";

/**
 * Atomically replaces all `calendar_blocks` for `userId` overlapping `[rangeStart, rangeEnd]`
 * with the newly generated schedule matrix inside a single PostgreSQL transaction.
 *
 * Refresh strategy:
 * - Preserves historical blocks strictly before `rangeStart`.
 * - Deletes any stale/overlapping blocks inside `[rangeStart, rangeEnd]` to prevent duplicates.
 * - Inserts the validated Allocated + Unallocated blocks.
 * - Rolls back completely if any insert fails so partial/stale data is never persisted.
 */
export async function replaceCalendarBlocksForRange(db, { userId, rangeStart, rangeEnd, blocks }) {
    return withTransaction(db, async (tx) => {
        await tx.query(
            `DELETE FROM calendar_blocks
             WHERE user_id = $1
               AND end_time > $2
               AND start_time < $3`,
            [userId, rangeStart, rangeEnd]
        );

        const inserted = [];

        for (const block of blocks) {
            const res = await tx.query(
                `INSERT INTO calendar_blocks (
                    user_id, start_time, end_time, slot_type, buffer_applied
                ) VALUES ($1, $2, $3, $4, $5)
                RETURNING event_id, user_id, start_time, end_time, slot_type, buffer_applied, created_at`,
                [userId, block.startTime, block.endTime, block.slotType, block.bufferApplied]
            );
            inserted.push(res.rows[0]);
        }

        return inserted;
    });
}

/**
 * Retrieves persisted calendar blocks for a user, optionally filtered by date window and slot type.
 */
export async function getCalendarBlocksForUser(db, { userId, from, to, slotType } = {}) {
    const conditions = ["user_id = $1"];
    const params = [userId];

    if (from) {
        params.push(from);
        conditions.push(`end_time > $${params.length}`);
    }

    if (to) {
        params.push(to);
        conditions.push(`start_time < $${params.length}`);
    }

    if (slotType) {
        params.push(slotType);
        conditions.push(`slot_type = $${params.length}`);
    }

    const result = await db.query(
        `SELECT event_id, user_id, start_time, end_time, slot_type, buffer_applied, created_at
         FROM calendar_blocks
         WHERE ${conditions.join(" AND ")}
         ORDER BY start_time ASC, slot_type ASC`,
        params
    );

    return result.rows;
}
