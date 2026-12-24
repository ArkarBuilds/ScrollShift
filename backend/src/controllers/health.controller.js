import { getHealthStatus } from "../services/health.service.js";

export function createHealthController({ db, nodeEnv = "development" }) {
    return {
        async getHealth(req, res, next) {
            try {
                const { httpStatus, body } = await getHealthStatus(db, { nodeEnv });
                res.status(httpStatus).json(body);
            } catch (error) {
                next(error);
            }
        }
    };
}
