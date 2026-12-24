export function createTelemetryController({ db, analyticsService }) {
    return {
        async recordEvent(req, res, next) {
            try {
                const {
                    clientEventId,
                    taskId,
                    targetUrl,
                    triggerTimestamp,
                    interactionStatus,
                    responseLatencyMs,
                    shapingWeek,
                    postTaskAction,
                    justificationText
                } = req.body;
                const payload = {
                    userId: req.user.userId,
                    clientEventId: clientEventId ?? null,
                    taskId: taskId ?? null,
                    targetUrl,
                    triggerTimestamp: triggerTimestamp ?? null,
                    interactionStatus,
                    responseLatencyMs: responseLatencyMs ?? null,
                    shapingWeek: shapingWeek ?? null,
                    postTaskAction: postTaskAction ?? null,
                    justificationText: justificationText ?? null
                };
                if (typeof analyticsService.recordInterceptionEventWithStatus === "function") {
                    const { event, duplicate } =
                        await analyticsService.recordInterceptionEventWithStatus(db, payload);
                    return res.status(duplicate ? 200 : 201).json({
                        status: duplicate ? "duplicate" : "recorded",
                        duplicate,
                        event
                    });
                }
                const event = await analyticsService.recordInterceptionEvent(db, payload);
                return res.status(201).json({ status: "recorded", duplicate: false, event });
            } catch (error) {
                return next(error);
            }
        },

        async recordSession(req, res, next) {
            try {
                const {
                    clientSessionId,
                    startTimestamp,
                    endTimestamp,
                    t1DistractionMin,
                    t2EducationalMin,
                    t3WorkspaceMin,
                    wlrFlag
                } = req.body;
                const payload = {
                    userId: req.user.userId,
                    clientSessionId: clientSessionId ?? null,
                    startTimestamp,
                    endTimestamp: endTimestamp ?? null,
                    t1DistractionMin,
                    t2EducationalMin,
                    t3WorkspaceMin,
                    wlrFlag
                };
                if (typeof analyticsService.recordTelemetrySessionWithStatus === "function") {
                    const { session, duplicate } =
                        await analyticsService.recordTelemetrySessionWithStatus(db, payload);
                    return res.status(duplicate ? 200 : 201).json({
                        status: duplicate ? "duplicate" : "recorded",
                        duplicate,
                        session
                    });
                }
                const session = await analyticsService.recordTelemetrySession(db, payload);
                return res.status(201).json({ status: "recorded", duplicate: false, session });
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
        },

        async recordReflectionEvent(req, res, next) {
            try {
                const {
                    reflectionId,
                    shapingWeek,
                    targetFeed,
                    continuousDurationMs,
                    requireTaskPivot,
                    responseChoice,
                    triggeredAt,
                    respondedAt
                } = req.body;
                const event = await analyticsService.recordReflectionEvent(db, {
                    userId: req.user.userId,
                    reflectionId,
                    shapingWeek,
                    targetFeed,
                    continuousDurationMs,
                    requireTaskPivot: Boolean(requireTaskPivot),
                    responseChoice: responseChoice ?? null,
                    triggeredAt: triggeredAt ?? null,
                    respondedAt: respondedAt ?? null
                });
                return res.status(201).json({ status: "recorded", event });
            } catch (error) {
                return next(error);
            }
        },

        async getReflectionEvents(req, res, next) {
            try {
                const events = await analyticsService.getReflectionEvents(db, {
                    userId: req.user.userId,
                    limit: req.query.limit
                });
                return res.status(200).json({ events });
            } catch (error) {
                return next(error);
            }
        },

        async recordWorkspaceLaunchEvent(req, res, next) {
            try {
                const {
                    launchId,
                    taskId,
                    sessionId,
                    shapingWeek,
                    targetFeed,
                    workspaceUri,
                    launchSource,
                    launchOutcome,
                    failureReason,
                    initiatedAt,
                    resolvedAt,
                    returnedAt
                } = req.body;
                const event = await analyticsService.recordWorkspaceLaunchEvent(db, {
                    userId: req.user.userId,
                    launchId,
                    taskId: taskId ?? null,
                    sessionId: sessionId ?? null,
                    shapingWeek,
                    targetFeed: targetFeed ?? null,
                    workspaceUri,
                    launchSource: launchSource || "post_task_overlay",
                    launchOutcome,
                    failureReason: failureReason ?? null,
                    initiatedAt: initiatedAt ?? null,
                    resolvedAt: resolvedAt ?? null,
                    returnedAt: returnedAt ?? null
                });
                return res.status(201).json({ status: "recorded", event });
            } catch (error) {
                return next(error);
            }
        },

        async getWorkspaceLaunchEvents(req, res, next) {
            try {
                const events = await analyticsService.getWorkspaceLaunchEvents(db, {
                    userId: req.user.userId,
                    limit: req.query.limit
                });
                return res.status(200).json({ events });
            } catch (error) {
                return next(error);
            }
        }
    };
}
