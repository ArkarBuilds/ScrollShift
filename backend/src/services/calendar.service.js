import { AppError } from "../utils/app-error.js";
import { buildSevenDayWindow } from "../utils/timezone.js";

const GOOGLE_FREEBUSY_ENDPOINT = "https://www.googleapis.com/calendar/v3/freeBusy";

async function parseJsonSafe(response) {
    try {
        return await response.json();
    } catch {
        return {};
    }
}

/**
 * Normalizes, clips, and merges raw busy intervals returned by Google Calendar FreeBusy.
 */
export function normalizeFreeBusyResponse({
    userId,
    timezone,
    rangeStartMs,
    rangeEndMs,
    calendarIds,
    responseBody
}) {
    const warnings = [];
    const rawIntervals = [];
    const calendarsMap = responseBody?.calendars && typeof responseBody.calendars === "object"
        ? responseBody.calendars
        : {};

    for (const calendarId of calendarIds) {
        const calEntry = calendarsMap[calendarId];

        if (!calEntry) {
            warnings.push(`Calendar "${calendarId}" was missing from Google FreeBusy response`);
            continue;
        }

        if (Array.isArray(calEntry.errors) && calEntry.errors.length > 0) {
            const reasons = calEntry.errors.map((e) => e.reason || e.domain || "unknown").join(", ");
            warnings.push(`Calendar "${calendarId}" reported error(s): ${reasons}`);
        }

        if (!Array.isArray(calEntry.busy)) {
            continue;
        }

        for (const item of calEntry.busy) {
            const startMs = Date.parse(item?.start);
            const endMs = Date.parse(item?.end);

            if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
                warnings.push(`Skipped malformed busy interval from calendar "${calendarId}"`);
                continue;
            }

            const clippedStart = Math.max(startMs, rangeStartMs);
            const clippedEnd = Math.min(endMs, rangeEndMs);

            if (clippedEnd <= clippedStart) {
                continue;
            }

            rawIntervals.push({ startMs: clippedStart, endMs: clippedEnd });
        }
    }

    rawIntervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

    const merged = [];
    for (const current of rawIntervals) {
        const last = merged[merged.length - 1];
        if (last && current.startMs <= last.endMs) {
            last.endMs = Math.max(last.endMs, current.endMs);
        } else {
            merged.push({ ...current });
        }
    }

    return {
        userId,
        timezone,
        rangeStart: new Date(rangeStartMs).toISOString(),
        rangeEnd: new Date(rangeEndMs).toISOString(),
        calendarIds,
        busyIntervals: merged.map((interval) => ({
            start: new Date(interval.startMs).toISOString(),
            end: new Date(interval.endMs).toISOString(),
            source: "google_calendar"
        })),
        warnings
    };
}

/**
 * Retrieves and normalizes a user's rolling 7-day Google Calendar FreeBusy schedule.
 */
export function createCalendarService({
    tokenService,
    fetchImpl = globalThis.fetch,
    defaultTimezone = "Asia/Kuala_Lumpur",
    nowFn = () => new Date()
}) {
    async function requestFreeBusy({ accessToken, timeMin, timeMax, timeZone, calendarIds }) {
        let response;
        try {
            response = await fetchImpl(GOOGLE_FREEBUSY_ENDPOINT, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                    Accept: "application/json"
                },
                body: JSON.stringify({
                    timeMin,
                    timeMax,
                    timeZone,
                    items: calendarIds.map((id) => ({ id }))
                })
            });
        } catch {
            throw new AppError("Network error while fetching Google Calendar FreeBusy data", {
                statusCode: 502,
                code: "GOOGLE_API_NETWORK_ERROR"
            });
        }

        const data = await parseJsonSafe(response);
        return { response, data };
    }

    async function fetchSevenDayFreeBusy(
        db,
        {
            userId,
            timezone = defaultTimezone,
            calendarIds = ["primary"],
            referenceDate = nowFn()
        }
    ) {
        const normalizedCalendarIds = Array.from(
            new Set(
                (Array.isArray(calendarIds) && calendarIds.length > 0 ? calendarIds : ["primary"])
                    .map((id) => String(id).trim())
                    .filter(Boolean)
            )
        );

        const window = buildSevenDayWindow(referenceDate, timezone);
        let tokenResult = await tokenService.getValidAccessToken(db, { userId });

        let { response, data } = await requestFreeBusy({
            accessToken: tokenResult.accessToken,
            timeMin: window.rangeStart,
            timeMax: window.rangeEnd,
            timeZone: timezone,
            calendarIds: normalizedCalendarIds
        });

        // If Google rejected an access token that appeared locally unexpired, attempt one forced refresh.
        if (response.status === 401 && !tokenResult.refreshed) {
            tokenResult = await tokenService.getValidAccessToken(db, {
                userId,
                forceRefresh: true
            });

            ({ response, data } = await requestFreeBusy({
                accessToken: tokenResult.accessToken,
                timeMin: window.rangeStart,
                timeMax: window.rangeEnd,
                timeZone: timezone,
                calendarIds: normalizedCalendarIds
            }));
        }

        if (!response.ok) {
            if (response.status === 401) {
                throw new AppError(
                    "Google Calendar authorization failed. Please reconnect your Google account.",
                    {
                        statusCode: 401,
                        code: "GOOGLE_RECONNECT_REQUIRED"
                    }
                );
            }

            if (response.status === 403) {
                throw new AppError(
                    "Google Calendar access was denied. Ensure calendar.readonly scope is granted.",
                    {
                        statusCode: 403,
                        code: "GOOGLE_CALENDAR_FORBIDDEN"
                    }
                );
            }

            if (response.status === 429) {
                throw new AppError("Google Calendar API rate limit exceeded. Please retry shortly.", {
                    statusCode: 429,
                    code: "GOOGLE_API_RATE_LIMITED"
                });
            }

            throw new AppError(
                data?.error?.message || "Google Calendar FreeBusy request failed",
                {
                    statusCode: response.status >= 500 ? 502 : response.status,
                    code: "GOOGLE_CALENDAR_API_ERROR"
                }
            );
        }

        return normalizeFreeBusyResponse({
            userId,
            timezone,
            rangeStartMs: window.rangeStartMs,
            rangeEndMs: window.rangeEndMs,
            calendarIds: normalizedCalendarIds,
            responseBody: data
        });
    }

    return {
        fetchSevenDayFreeBusy
    };
}
