import { AppError } from "../utils/app-error.js";

const PG_ERROR_MAP = Object.freeze({
    "22P02": { statusCode: 400, code: "INVALID_INPUT", message: "Invalid input syntax" },
    "23502": { statusCode: 400, code: "MISSING_REQUIRED_FIELD", message: "Missing required field" },
    "23503": { statusCode: 400, code: "FOREIGN_KEY_VIOLATION", message: "Referenced record does not exist" },
    "23505": { statusCode: 409, code: "UNIQUE_VIOLATION", message: "Resource already exists" },
    "23514": { statusCode: 400, code: "CHECK_VIOLATION", message: "Input violates data constraint" }
});

export function notFoundHandler(req, res, next) {
    next(
        new AppError(`Route not found: ${req.method} ${req.originalUrl}`, {
            statusCode: 404,
            code: "NOT_FOUND"
        })
    );
}

export function createErrorHandler({ nodeEnv = "development" } = {}) {
    // Express requires all 4 parameters to recognize an error-handling middleware.
    // eslint-disable-next-line no-unused-vars
    return (err, req, res, next) => {
        if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
            return res.status(400).json({
                error: {
                    code: "INVALID_JSON",
                    message: "Request body contains invalid JSON"
                }
            });
        }

        if (err instanceof AppError || err?.isOperational) {
            const payload = {
                error: {
                    code: err.code || "APPLICATION_ERROR",
                    message: err.message
                }
            };

            if (err.details) {
                payload.error.details = err.details;
            }

            return res.status(err.statusCode || 500).json(payload);
        }

        if (err?.code && PG_ERROR_MAP[err.code]) {
            const mapped = PG_ERROR_MAP[err.code];
            return res.status(mapped.statusCode).json({
                error: {
                    code: mapped.code,
                    message: mapped.message
                }
            });
        }

        if (nodeEnv !== "test") {
            console.error("[Error]", err);
        }

        return res.status(500).json({
            error: {
                code: "INTERNAL_ERROR",
                message: nodeEnv === "production"
                    ? "Internal server error"
                    : err?.message || "Internal server error"
            }
        });
    };
}
