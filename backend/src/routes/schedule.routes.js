import { Router } from "express";
import { z } from "zod";
import { createScheduleController } from "../controllers/schedule.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";
import { AUTH_TOKEN_SCOPES } from "../services/auth-token.service.js";

const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-4]):([0-5]\d)$/, "Expected HH:MM format");

const syncBodySchema = z
    .object({
        timezone: z.string().trim().min(1).optional(),
        calendarIds: z.array(z.string().trim().min(1)).min(1).max(25).optional(),
        referenceDate: z.string().datetime({ offset: true }).optional(),
        wakeUpTime: timeOfDaySchema.optional(),
        dayEndTime: timeOfDaySchema.optional(),
        bufferMinutes: z.number().int().min(0).max(120).optional(),
        minLearningDurationMinutes: z.number().int().min(1).max(240).optional(),
        mealExclusions: z
            .array(
                z.object({
                    name: z.string().trim().min(1).optional(),
                    start: timeOfDaySchema,
                    end: timeOfDaySchema
                })
            )
            .optional()
    })
    .default({});

const getScheduleQuerySchema = z.object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    slotType: z.enum(["Allocated", "Unallocated"]).optional()
});

const listCalendarsQuerySchema = z.object({});

const saveCalendarsBodySchema = z.object({
    calendarIds: z.array(z.string().trim().min(1)).min(1).max(25)
});

export function createScheduleRoutes({ db, scheduleSyncService, authTokenService = null, nowFn }) {
    const router = Router();
    const controller = createScheduleController({ db, scheduleSyncService });
    const requireDashboardUser = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [AUTH_TOKEN_SCOPES.DASHBOARD],
        nowFn
    });
    const requireDashboardOrExtension = createUserContextMiddleware({
        db,
        authTokenService,
        allowedScopes: [AUTH_TOKEN_SCOPES.DASHBOARD, AUTH_TOKEN_SCOPES.EXTENSION],
        nowFn
    });

    router.get(
        "/calendars",
        requireDashboardUser,
        validateRequest({ query: listCalendarsQuerySchema }),
        controller.listCalendars
    );

    router.put(
        "/calendars",
        requireDashboardUser,
        validateRequest({ body: saveCalendarsBodySchema }),
        controller.saveCalendarSelection
    );

    router.post(
        "/sync",
        requireDashboardOrExtension,
        validateRequest({ body: syncBodySchema }),
        controller.syncSchedule
    );

    router.get(
        "/",
        requireDashboardOrExtension,
        validateRequest({ query: getScheduleQuerySchema }),
        controller.getSchedule
    );

    return router;
}
