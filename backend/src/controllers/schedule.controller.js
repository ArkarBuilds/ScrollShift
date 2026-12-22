export function createScheduleController({ db, scheduleSyncService }) {
    return {
        async syncSchedule(req, res, next) {
            try {
                const {
                    timezone,
                    calendarIds,
                    referenceDate,
                    wakeUpTime,
                    dayEndTime,
                    bufferMinutes,
                    minLearningDurationMinutes,
                    mealExclusions
                } = req.body || {};

                const scheduleConfig = {};
                if (wakeUpTime !== undefined) scheduleConfig.wakeUpTime = wakeUpTime;
                if (dayEndTime !== undefined) scheduleConfig.dayEndTime = dayEndTime;
                if (bufferMinutes !== undefined) scheduleConfig.bufferMinutes = bufferMinutes;
                if (minLearningDurationMinutes !== undefined) {
                    scheduleConfig.minLearningDurationMinutes = minLearningDurationMinutes;
                }
                if (mealExclusions !== undefined) scheduleConfig.mealExclusions = mealExclusions;

                const summary = await scheduleSyncService.syncUserSchedule(db, {
                    userId: req.user.userId,
                    timezone,
                    calendarIds,
                    referenceDate,
                    scheduleConfig
                });

                return res.status(200).json(summary);
            } catch (error) {
                return next(error);
            }
        },

        async getSchedule(req, res, next) {
            try {
                const { from, to, slotType } = req.query;
                const result = await scheduleSyncService.getUserSchedule(db, {
                    userId: req.user.userId,
                    from,
                    to,
                    slotType
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async listCalendars(req, res, next) {
            try {
                const result = await scheduleSyncService.listUserCalendars(db, {
                    userId: req.user.userId
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async saveCalendarSelection(req, res, next) {
            try {
                const { calendarIds } = req.body;
                const result = await scheduleSyncService.updateUserCalendarSelection(db, {
                    userId: req.user.userId,
                    calendarIds
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        }
    };
}
