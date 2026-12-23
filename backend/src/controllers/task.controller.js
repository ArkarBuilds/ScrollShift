export function createTaskController({ db, taskGenerationService, answerEvaluationService = null }) {
    return {
        async generateTasks(req, res, next) {
            try {
                const { count, taskType, force } = req.body || {};
                const result = await taskGenerationService.generateTasksForUser(db, {
                    userId: req.user.userId,
                    count,
                    taskType,
                    force
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async getAvailableTasks(req, res, next) {
            try {
                const { limit, targetDomain, taskType } = req.query;
                const result = await taskGenerationService.getAvailableTasks(db, {
                    userId: req.user.userId,
                    limit,
                    targetDomain,
                    taskType
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async getTaskStatus(req, res, next) {
            try {
                const result = await taskGenerationService.getTaskStatus(db, {
                    userId: req.user.userId
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async getTaskHistory(req, res, next) {
            try {
                const { limit, status } = req.query;
                const result = await taskGenerationService.getTaskHistory(db, {
                    userId: req.user.userId,
                    limit,
                    status
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async updateTaskStatus(req, res, next) {
            try {
                const result = await taskGenerationService.setTaskStatus(db, {
                    userId: req.user.userId,
                    taskId: req.params.taskId,
                    status: req.body.status
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async syncTasks(req, res, next) {
            try {
                const { limit } = req.body || {};
                const result = await taskGenerationService.syncTasksForExtension(db, {
                    userId: req.user.userId,
                    limit
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async evaluateTaskAnswer(req, res, next) {
            try {
                const { submittedAnswer, source, targetUrl, responseLatencyMs } = req.body;
                const result = await answerEvaluationService.submitAndEvaluateTaskAnswer(db, {
                    userId: req.user.userId,
                    taskId: req.params.taskId,
                    submittedAnswer,
                    source,
                    targetUrl: targetUrl ?? null,
                    responseLatencyMs: responseLatencyMs ?? null
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        },

        async recordPostTaskAction(req, res, next) {
            try {
                const { action, justificationText } = req.body;
                const result = await answerEvaluationService.recordPostTaskAction(db, {
                    userId: req.user.userId,
                    taskId: req.params.taskId,
                    action,
                    justificationText: justificationText ?? null
                });
                return res.status(200).json(result);
            } catch (error) {
                return next(error);
            }
        }
    };
}
