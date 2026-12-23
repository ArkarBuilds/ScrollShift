export function createTelemetryController({ db, analyticsService }) {
    return {
        async recordEvent(req, res, next) {
            try {
                const { taskId, targetUrl, triggerTimestamp, interactionStatus, responseLatencyMs } =
                    req.body;
                const event = await analyticsService.recordInterceptionEvent(db, {
                    userId: req.user.userId,
                    taskId: taskId ?? null,
                    targetUrl,
                    triggerTimestamp: triggerTimestamp ?? null,
                    interactionStatus,
                    responseLatencyMs: responseLatencyMs ?? null
                });
                return res.status(201).json({ status: "recorded", event });
            } catch (error) {
                return next(error);
            }
        },

        async recordSession(req, res, next) {
            try {
                const {
                    startTimestamp,
                    endTimestamp,
                    t1DistractionMin,
                    t2EducationalMin,
                    t3WorkspaceMin,
                    wlrFlag
                } = req.body;
                const session = await analyticsService.recordTelemetrySession(db, {
                    userId: req.user.userId,
                    startTimestamp,
                    endTimestamp: endTimestamp ?? null,
                    t1DistractionMin,
                    t2EducationalMin,
                    t3WorkspaceMin,
                    wlrFlag
                });
                return res.status(201).json({ status: "recorded", session });
            } catch (error) {
                return next(error);
            }
        },

        async getAnalytics(req, res, next) {
            try {
                const analytics = await analyticsService.getBehaviouralAnalytics(db, {
                    userId: req.user.userId,
                    range: req.query.range,
                    timezone: req.query.timezone
                });
                return res.status(200).json(analytics);
            } catch (error) {
                return next(error);
            }
        }
    };
}
