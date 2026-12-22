import { AppError } from "./app-error.js";

const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-4]):([0-5]\d)$/;

export function assertValidTimeZone(timeZone) {
    if (typeof timeZone !== "string" || timeZone.trim().length === 0) {
        throw new AppError("A valid IANA timezone is required", {
            statusCode: 400,
            code: "INVALID_TIMEZONE"
        });
    }

    try {
        new Intl.DateTimeFormat("en-US", { timeZone });
    } catch {
        throw new AppError(`Invalid IANA timezone: ${timeZone}`, {
            statusCode: 400,
            code: "INVALID_TIMEZONE"
        });
    }
}

export function parseTimeOfDay(hhmm, fieldName = "time") {
    if (typeof hhmm !== "string" || !TIME_OF_DAY_PATTERN.test(hhmm.trim())) {
        throw new AppError(`Invalid ${fieldName} format "${hhmm}". Expected HH:MM (00:00–24:00).`, {
            statusCode: 400,
            code: "INVALID_TIME_OF_DAY"
        });
    }

    const match = TIME_OF_DAY_PATTERN.exec(hhmm.trim());
    const hour = Number(match[1]);
    const minute = Number(match[2]);

    if (hour === 24 && minute > 0) {
        throw new AppError(`Invalid ${fieldName} "${hhmm}". Maximum allowed value is 24:00.`, {
            statusCode: 400,
            code: "INVALID_TIME_OF_DAY"
        });
    }

    return { hour, minute };
}

/**
 * Extracts civil date/time components for a UTC epoch timestamp in a given IANA timezone.
 */
export function getZonedDateParts(utcMs, timeZone) {
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
    });

    const parts = formatter.formatToParts(new Date(utcMs));
    const map = {};
    for (const part of parts) {
        if (part.type !== "literal") {
            map[part.type] = Number(part.value);
        }
    }

    return {
        year: map.year,
        month: map.month,
        day: map.day,
        hour: map.hour === 24 ? 0 : map.hour,
        minute: map.minute,
        second: map.second
    };
}

/**
 * Returns the timezone UTC offset in milliseconds at `utcMs` (positive east of UTC).
 */
export function getTimeZoneOffsetMs(utcMs, timeZone) {
    const parts = getZonedDateParts(utcMs, timeZone);
    const asUtc = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second
    );
    const truncatedUtcMs = Math.floor(utcMs / 1000) * 1000;
    return asUtc - truncatedUtcMs;
}

/**
 * Advances a civil calendar date `{ year, month, day }` by `deltaDays`.
 */
export function addCalendarDays({ year, month, day }, deltaDays) {
    const date = new Date(Date.UTC(year, month - 1, day + deltaDays));
    return {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate()
    };
}

/**
 * Converts a local wall-clock time `{ year, month, day, hour, minute, second }` in `timeZone`
 * to a UTC epoch timestamp in milliseconds, handling DST transitions accurately.
 */
export function zonedWallTimeToUtcMs({ year, month, day, hour, minute, second = 0 }, timeZone) {
    let targetDate = { year, month, day };
    let targetHour = hour;

    if (hour === 24 && minute === 0 && second === 0) {
        targetDate = addCalendarDays(targetDate, 1);
        targetHour = 0;
    }

    const guess = Date.UTC(
        targetDate.year,
        targetDate.month - 1,
        targetDate.day,
        targetHour,
        minute,
        second
    );

    const offset1 = getTimeZoneOffsetMs(guess, timeZone);
    let candidate = guess - offset1;

    const offset2 = getTimeZoneOffsetMs(candidate, timeZone);
    if (offset2 !== offset1) {
        candidate = guess - offset2;
    }

    return candidate;
}

/**
 * Builds an explicit 7-day scheduling window starting at local midnight of `referenceDate`
 * in `timeZone` and ending at local midnight 7 calendar days later.
 */
export function buildSevenDayWindow(referenceDate = new Date(), timeZone = "Asia/Kuala_Lumpur") {
    assertValidTimeZone(timeZone);

    const refMs = referenceDate instanceof Date ? referenceDate.getTime() : Date.parse(referenceDate);
    if (!Number.isFinite(refMs)) {
        throw new AppError("Invalid referenceDate supplied for seven-day window", {
            statusCode: 400,
            code: "INVALID_DATE"
        });
    }

    const startParts = getZonedDateParts(refMs, timeZone);
    const startDate = { year: startParts.year, month: startParts.month, day: startParts.day };
    const endDate = addCalendarDays(startDate, 7);

    const rangeStartMs = zonedWallTimeToUtcMs({ ...startDate, hour: 0, minute: 0 }, timeZone);
    const rangeEndMs = zonedWallTimeToUtcMs({ ...endDate, hour: 0, minute: 0 }, timeZone);

    return {
        startDate,
        endDate,
        rangeStartMs,
        rangeEndMs,
        rangeStart: new Date(rangeStartMs).toISOString(),
        rangeEnd: new Date(rangeEndMs).toISOString()
    };
}
