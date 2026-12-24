import { z } from "zod";
import { findUserById } from "../queries/oauth.queries.js";
import { AppError } from "../utils/app-error.js";

const uuidSchema = z.string().uuid();

/**
 * Development-compatible application user identification middleware.
 *
 * Full user authentication (JWT/session cookies) is not yet part of WP2 Batch 2.
 * Compatibility design:
 * - If upstream auth middleware has already set `req.user.userId`, it is used directly.
 * - Otherwise, reads `userId` from `x-user-id` header (or `req.query.userId` / `req.body.userId`
 *   where allowed for browser redirect flows) and verifies the UUID exists in `users`.
 * - Never treats a Google account as a replacement for an application `user_id`.
 */
export function createUserContextMiddleware({
    db,
    allowQuery = false,
    allowBody = false,
    nowFn
}) {
    const getNow = () => (typeof nowFn === "function" ? new Date(nowFn()) : undefined);

    return async (req, res, next) => {
        try {
            const candidateUserId =
                req.user?.userId ||
                req.header("x-user-id") ||
                (allowQuery ? req.query?.userId : undefined) ||
                (allowBody ? req.body?.userId : undefined);

            if (!candidateUserId) {
                return next(
                    new AppError(
                        "Application user identification required (provide x-user-id header or userId)",
                        {
                            statusCode: 401,
                            code: "USER_IDENTIFICATION_REQUIRED"
                        }
                    )
                );
            }

            const parsed = uuidSchema.safeParse(String(candidateUserId).trim());
            if (!parsed.success) {
                return next(
                    new AppError("userId must be a valid UUID", {
                        statusCode: 400,
                        code: "INVALID_USER_ID"
                    })
                );
            }

            const user = await findUserById(db, parsed.data, { now: getNow() });
            if (!user) {
                return next(
                    new AppError("Application user not found", {
                        statusCode: 404,
                        code: "USER_NOT_FOUND"
                    })
                );
            }

            req.user = {
                userId: user.user_id,
                email: user.email,
                currentShapingWeek: user.current_shaping_week
            };

            return next();
        } catch (error) {
            return next(error);
        }
    };
}
