import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { AppError } from './errorHandler.js';
import { query } from '../db/connection.js';

export const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    console.error('[AUTH] FATAL: JWT_SECRET environment variable is not set!');
    process.exit(1);
}
export const JWT_EXPIRES_IN = '24h';
const JWT_REFRESH_EXPIRES_IN = '7d';

// Generate JWT token with institute context
export function generateToken(user) {
    try {
        return jwt.sign(
            {
                id: user.id,
                email: user.email,
                role: user.role,
                institute_id: user.institute_id || null,
            },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRES_IN }
        );
    } catch (error) {
        throw new AppError('Failed to generate authentication token', 500);
    }
}

// Generate refresh token
export function generateRefreshToken(user) {
    try {
        return jwt.sign(
            { id: user.id, type: 'refresh' },
            JWT_SECRET,
            { expiresIn: JWT_REFRESH_EXPIRES_IN }
        );
    } catch (error) {
        throw new AppError('Failed to generate refresh token', 500);
    }
}

// The accounts-section login ('accountant') may only reach fee endpoints, the
// read-only lists the Fees page needs, notices, and its own account. Many GET
// routes are not role-restricted, so this allowlist is what keeps academic
// data (attendance, exams, reports, AI) out of reach for this role.
const ACCOUNTANT_ACCESS = [
    { methods: null, pattern: /^\/api\/auth(\/|$)/ },
    { methods: null, pattern: /^\/api\/fees(\/|$)/ },
    { methods: null, pattern: /^\/api\/notifications(\/|$)/ },
    { methods: ['GET'], pattern: /^\/api\/students\/?$/ },
    { methods: ['GET'], pattern: /^\/api\/classes\/?$/ },
    { methods: ['GET'], pattern: /^\/api\/academic-years(\/current)?\/?$/ },
    { methods: ['GET'], pattern: /^\/api\/reports\/fee-summary\/?$/ },
    { methods: ['GET'], pattern: /^\/api\/notices(\/[^/]+)?\/?$/ },
];

export function isAccountantAllowed(method, path) {
    return ACCOUNTANT_ACCESS.some(rule =>
        rule.pattern.test(path) && (!rule.methods || rule.methods.includes(method))
    );
}

// The token alone can't tell us that an account was switched off or still has the
// password the office gave out, so look that up (cached briefly to spare the DB).
const USER_STATUS_TTL_MS = 30_000;
const userStatusCache = new Map();

async function getUserStatus(userId) {
    const hit = userStatusCache.get(userId);
    if (hit && Date.now() - hit.at < USER_STATUS_TTL_MS) return hit;
    const { rows } = await query('SELECT is_active, must_change_password FROM users WHERE id = $1', [userId]);
    const status = { exists: !!rows[0], is_active: rows[0]?.is_active !== false, must_change_password: !!rows[0]?.must_change_password, at: Date.now() };
    userStatusCache.set(userId, status);
    if (userStatusCache.size > 5000) userStatusCache.clear();
    return status;
}

/** Call after changing a user's password / active flag so the next request sees it. */
export function forgetUserStatus(userId) {
    if (userId) userStatusCache.delete(userId);
}

// Verify JWT token middleware — attaches user + institute context
export async function authenticate(req, res, next) {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            throw new AppError('Authentication required. Please provide a valid token.', 401);
        }

        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);
        const path = req.originalUrl.split('?')[0];

        if (decoded.role === 'accountant') {
            if (!isAccountantAllowed(req.method, path)) {
                throw new AppError('Access denied. The accounts login can only use fee features.', 403);
            }
        }

        const status = await getUserStatus(decoded.id);
        if (!status.exists || !status.is_active) {
            throw new AppError('This account has been deactivated. Please contact the institute.', 401);
        }
        // Until the first-login password is replaced, only the auth endpoints work
        if (status.must_change_password && !/^\/api\/auth(\/|$)/.test(path)) {
            throw new AppError('Please set a new password before continuing.', 403, { code: 'PASSWORD_CHANGE_REQUIRED' });
        }

        req.user = decoded;
        // Attach institute_id for easy tenant scoping in all routes
        req.instituteId = decoded.institute_id || null;
        next();
    } catch (error) {
        if (error instanceof AppError) {
            return next(error);
        }
        if (error.name === 'TokenExpiredError') {
            return next(new AppError('Token has expired. Please login again.', 401));
        }
        if (error.name === 'JsonWebTokenError' || error.name === 'NotBeforeError') {
            return next(new AppError('Invalid authentication token.', 401));
        }
        // Anything else (e.g. a database hiccup) is a server error, not a reason to log the user out
        next(error);
    }
}

// Optional JWT auth middleware — does not fail when token is missing/invalid
export function authenticateOptional(req, res, next) {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return next();
        }

        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, JWT_SECRET);

        req.user = decoded;
        req.instituteId = decoded.institute_id || null;
        next();
    } catch (error) {
        // Ignore invalid/expired token in optional mode and continue as guest
        next();
    }
}

// Destructive actions (deleting students, teachers, subjects) need the signed-in
// user's own password in the request body as { password }. A wrong password is a
// 403, not a 401, so the client does not treat it as an expired session.
export async function requirePasswordConfirmation(req, res, next) {
    try {
        const password = req.body?.password;
        if (!password) throw new AppError('Enter your password to confirm this action.', 400);

        const { rows } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
        const matches = rows[0] && await bcrypt.compare(password, rows[0].password_hash);
        if (!matches) throw new AppError('Incorrect password. Nothing was deleted.', 403);
        next();
    } catch (error) {
        next(error);
    }
}

// Role-based access control middleware
export function authorize(...allowedRoles) {
    return (req, res, next) => {
        try {
            if (!req.user) {
                throw new AppError('Authentication required.', 401);
            }

            if (!allowedRoles.includes(req.user.role)) {
                throw new AppError(
                    `Access denied. Required role(s): ${allowedRoles.join(', ')}. Your role: ${req.user.role}`,
                    403
                );
            }

            next();
        } catch (error) {
            next(error);
        }
    };
}

// Ensure user belongs to the institute they're accessing
export function requireInstitute(req, res, next) {
    try {
        if (!req.user) {
            throw new AppError('Authentication required.', 401);
        }
        // Super admins bypass institute check
        if (req.user.role === 'super_admin') {
            return next();
        }
        if (!req.instituteId) {
            throw new AppError('Institute context required.', 403);
        }
        next();
    } catch (error) {
        next(error);
    }
}

export async function logAudit({ instituteId, userId, action, entityType, entityId, oldValues, newValues, req }) {
    try {
        const { randomUUID } = await import('crypto');
        await query(
            `INSERT INTO audit_logs (id, institute_id, user_id, action, entity_type, entity_id, old_values, new_values, ip_address, user_agent)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
                `audit_${randomUUID().replace(/-/g, '').substring(0, 12)}`,
                instituteId || null,
                userId || null,
                action,
                entityType,
                entityId || null,
                oldValues ? JSON.stringify(oldValues) : null,
                newValues ? JSON.stringify(newValues) : null,
                req?.ip || req?.headers?.['x-forwarded-for'] || null,
                req?.headers?.['user-agent'] || null,
            ]
        );
    } catch (error) {
        console.error('[AUDIT] Failed to log audit:', error.message);
        // Don't throw — audit failure shouldn't break the main operation
    }
}

// Check if faculty has specific permission based on their assignment role (class_teacher or subject_teacher)
export async function checkFacultyPermission(req, classId, permissionKey) {
    if (['super_admin', 'institute_admin'].includes(req.user.role)) return true;
    if (req.user.role !== 'faculty') return false;

    // Check if they are class teacher or subject teacher for this class
    const { rows: assignmentRows } = await query(
        `SELECT is_class_teacher FROM teacher_assignments ta
         JOIN teachers t ON ta.teacher_id = t.id
         WHERE t.user_id = $1 AND ta.class_id = $2`,
        [req.user.id, classId]
    );

    if (assignmentRows.length === 0) return false; // Not assigned to this class at all

    // If they have multiple assignments in this class (e.g. they teach two subjects),
    // they are a 'class_teacher' if ANY assignment is is_class_teacher = true
    const isClassTeacher = assignmentRows.some(row => row.is_class_teacher);
    const assignedRole = isClassTeacher ? 'class_teacher' : 'subject_teacher';

    // Now check the institute permissions for this role
    const { rows: permRows } = await query(
        `SELECT permissions FROM institute_role_permissions 
         WHERE institute_id = $1 AND role = $2`,
        [req.instituteId, assignedRole]
    );

    // If no permission object exists yet in DB, fall back to safe defaults
    let permissions = {};
    if (permRows.length > 0) {
        permissions = permRows[0].permissions;
    } else {
        if (assignedRole === 'class_teacher') {
            permissions = { manage_students: true, manage_attendance: true, manage_remarks: true, manage_exams: false };
        } else {
            permissions = { manage_students: false, manage_attendance: false, manage_remarks: false, manage_exams: false };
        }
    }

    return permissions[permissionKey] === true;
}
