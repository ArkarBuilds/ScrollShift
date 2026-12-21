import { getHealthStatus } from "../services/health.service.js";

export function createHealthController({ db }) {
    return {
        async getHealth(req, res, next) {
            try {
                const { httpStatus, body } = await getHealthStatus(db);
                res.status(httpStatus).json(body);
            } catch (error) {
                next(error);
            }
        }
    };
}
