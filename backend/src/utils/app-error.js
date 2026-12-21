/**
 * Application error with explicit HTTP status code and machine-readable error code.
 */
export class AppError extends Error {
    constructor(message, { statusCode = 500, code = "INTERNAL_ERROR", details = null } = {}) {
        super(message);
        this.name = "AppError";
        this.statusCode = statusCode;
        this.code = code;
        this.details = details;
        this.isOperational = true;
    }
}
