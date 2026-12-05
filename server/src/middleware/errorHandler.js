// Custom application error with status codes for structured error handling
export class AppError extends Error {
    constructor(message, statusCode = 500, details = null) {
        super(message);
        this.name = 'AppError';
        this.statusCode = statusCode;
        this.details = details;
        this.isOperational = true;
    }
}

// Async route wrapper — catches promise rejections automatically
export function asyncHandler(fn) {
    return (req, res, next) => {
        try {
            const result = fn(req, res, next);
            if (result && typeof result.catch === 'function') {
                result.catch(next);
            }
        } catch (error) {
            next(error);
        }
    };
}

// Global error handler middleware
export function errorHandler(err, req, res, _next) {
    const requestId = req.requestId || 'unknown';
    const isProduction = process.env.NODE_ENV === 'production';

    // Turn common database constraint errors into clear messages instead of a bare 500
    if (!err.statusCode && err.code) {
        const pgMessages = {
            '23505': [409, 'This already exists (duplicate entry).'],
            '23503': [409, req.method === 'DELETE'
                ? "This can't be deleted because other records still use it (e.g. exams, attendance, fees or payments)."
                : 'A linked record (class, subject, student, ...) was not found.'],
            '23502': [400, 'A required field is missing.'],
            '22007': [400, 'Invalid date. Use the date picker or YYYY-MM-DD.'],
            '22008': [400, 'Invalid date. Use the date picker or YYYY-MM-DD.'],
            '22P02': [400, 'Invalid value in one of the fields.'],
            '23514': [400, 'One of the values is not allowed.'],
        };
        const mapped = pgMessages[err.code];
        if (mapped) {
            err.statusCode = mapped[0];
            err.message = `${mapped[1]}${isProduction ? '' : ` [${err.message}]`}`;
        }
    }
    const statusCode = err.statusCode || 500;

    // Log the full error for debugging
    console.error(`[ERROR] [${requestId}] ${err.name}: ${err.message}`);
    if (!isProduction && err.stack) {
        console.error(`[ERROR] [${requestId}] Stack:`, err.stack);
    }

    const response = {
        success: false,
        error: {
            message: isProduction && statusCode === 500 ? 'Internal Server Error' : err.message,
            code: err.name || 'INTERNAL_ERROR',
            requestId,
        },
    };

    // Include details in non-production
    if (!isProduction && err.details) {
        response.error.details = err.details;
    }

    // Include stack trace in development
    if (!isProduction && err.stack) {
        response.error.stack = err.stack;
    }

    res.status(statusCode).json(response);
}

// 404 handler
export function notFoundHandler(req, res) {
    res.status(404).json({
        success: false,
        error: {
            message: `Route not found: ${req.method} ${req.originalUrl}`,
            code: 'NOT_FOUND',
            requestId: req.requestId || 'unknown',
        },
    });
}
