import { Router } from "express";
import { createHealthController } from "../controllers/health.controller.js";

export function createHealthRoutes({ db }) {
    const router = Router();
    const healthController = createHealthController({ db });

    router.get("/", healthController.getHealth);

    return router;
}
