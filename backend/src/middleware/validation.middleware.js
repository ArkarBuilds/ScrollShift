import { AppError } from "../utils/app-error.js";

/**
 * Reusable Zod request validation middleware.
 * Accepts optional schemas for `body`, `query`, and `params`.
 */
export function validateRequest({ body, query, params } = {}) {
    return (req, res, next) => {
        const targets = [
            ["params", params],
            ["query", query],
            ["body", body]
        ];

        const issues = [];

        for (const [location, schema] of targets) {
            if (!schema) {
                continue;
            }

            const result = schema.safeParse(req[location]);

            if (!result.success) {
                for (const issue of result.error.issues) {
                    issues.push({
                        location,
                        path: issue.path.join("."),
                        message: issue.message
                    });
                }
            } else {
                req[location] = result.data;
            }
        }

        if (issues.length > 0) {
            return next(
                new AppError("Request validation failed", {
                    statusCode: 400,
                    code: "VALIDATION_ERROR",
                    details: issues
                })
            );
        }

        return next();
    };
}
