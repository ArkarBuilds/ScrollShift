import { Router } from "express";
import { createHealthController } from "../controllers/health.controller.js";

export function createHealthRoutes({ db, nodeEnv = "development" }) {
    const router = Router();
    const healthController = createHealthController({ db, nodeEnv });

    router.get("/", healthController.getHealth);

    return router;
}
