import { Router } from "express";
import { z } from "zod";
import { createScheduleController } from "../controllers/schedule.controller.js";
import { createUserContextMiddleware } from "../middleware/user-context.middleware.js";
import { validateRequest } from "../middleware/validation.middleware.js";

const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-4]):([0-5]\d)$/, "Expected HH:MM format");

const syncBodySchema = z
    .object({
        userId: z.string().uuid().optional(),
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
    userId: z.string().uuid().optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    slotType: z.enum(["Allocated", "Unallocated"]).optional()
});

const listCalendarsQuerySchema = z.object({
    userId: z.string().uuid().optional()
});

const saveCalendarsBodySchema = z.object({
    userId: z.string().uuid().optional(),
    calendarIds: z.array(z.string().trim().min(1)).min(1).max(25)
});

export function createScheduleRoutes({ db, scheduleSyncService, nowFn }) {
    const router = Router();
    const controller = createScheduleController({ db, scheduleSyncService });
    const requireUserForSync = createUserContextMiddleware({ db, allowBody: true, nowFn });
    const requireUserForGet = createUserContextMiddleware({ db, allowQuery: true, nowFn });
    const requireUserForCalendarsWrite = createUserContextMiddleware({ db, allowBody: true, nowFn });

    router.get(
        "/calendars",
        validateRequest({ query: listCalendarsQuerySchema }),
        requireUserForGet,
        controller.listCalendars
    );

    router.put(
        "/calendars",
        validateRequest({ body: saveCalendarsBodySchema }),
        requireUserForCalendarsWrite,
        controller.saveCalendarSelection
    );

    router.post(
        "/sync",
        validateRequest({ body: syncBodySchema }),
        requireUserForSync,
        controller.syncSchedule
    );

    router.get(
        "/",
        validateRequest({ query: getScheduleQuerySchema }),
        requireUserForGet,
        controller.getSchedule
    );

    return router;
}
