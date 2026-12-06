import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { query } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

// Accounts-section logins (role 'accountant'), managed by the institute admin.
// Accounts are deactivated rather than deleted: fee payments keep a
// recorded_by reference to the user who entered them.
const router = Router();
router.use(authenticate, requireInstitute, authorize('institute_admin', 'super_admin'));

const PUBLIC_COLUMNS = 'id, name, email, phone, is_active, last_login, created_at';
const MIN_PASSWORD_LENGTH = 8;

function instituteIdFor(req) {
    return req.user.role === 'super_admin'
        ? (req.query.institute_id || req.body?.institute_id)
        : req.instituteId;
}

async function findAccountant(id, instId) {
    const { rows } = await query(
        `SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1 AND institute_id = $2 AND role = 'accountant'`,
        [id, instId]
    );
    if (!rows[0]) throw new AppError('Accounts login not found', 404);
    return rows[0];
}

// GET /api/accountants
router.get('/', asyncHandler(async (req, res) => {
    const instId = instituteIdFor(req);
    if (!instId) throw new AppError('institute_id is required', 400);

    const { rows } = await query(
        `SELECT ${PUBLIC_COLUMNS} FROM users
         WHERE institute_id = $1 AND role = 'accountant'
         ORDER BY is_active DESC, name`,
        [instId]
    );
    res.json({ success: true, data: { accountants: rows } });
}));

// POST /api/accountants — create a login
router.post('/', asyncHandler(async (req, res) => {
    const instId = instituteIdFor(req);
    if (!instId) throw new AppError('institute_id is required', 400);

    const name = req.body.name?.trim();
    const email = req.body.email?.trim().toLowerCase();
    const phone = req.body.phone?.trim() || null;
    const { password } = req.body;

    if (!name || !email) throw new AppError('Name and email are required', 400);
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
        throw new AppError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400);
    }

    const clash = await query('SELECT id FROM users WHERE LOWER(email) = $1 AND institute_id = $2', [email, instId]);
    if (clash.rows[0]) throw new AppError('Someone in this institute already uses this email', 409);

    const id = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
    const passwordHash = await bcrypt.hash(password, 12);
    await query(
        `INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password)
         VALUES ($1, $2, $3, $4, $5, 'accountant', $6, true)`,
        [id, instId, name, email, passwordHash, phone]
    );

    await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_accountant', entityType: 'user', entityId: id, newValues: { name, email }, req });
    res.status(201).json({ success: true, data: { accountant: await findAccountant(id, instId) } });
}));

// PUT /api/accountants/:id — update name/phone, activate or deactivate
router.put('/:id', asyncHandler(async (req, res) => {
    const instId = instituteIdFor(req);
    const before = await findAccountant(req.params.id, instId);

    const name = req.body.name?.trim() || null;
    const phone = req.body.phone === undefined ? undefined : (req.body.phone?.trim() || null);
    const isActive = typeof req.body.is_active === 'boolean' ? req.body.is_active : null;

    await query(
        `UPDATE users SET name = COALESCE($1, name),
             phone = CASE WHEN $2::boolean THEN $3 ELSE phone END,
             is_active = COALESCE($4, is_active), updated_at = NOW()
         WHERE id = $5 AND institute_id = $6 AND role = 'accountant'`,
        [name, phone !== undefined, phone ?? null, isActive, req.params.id, instId]
    );

    const after = await findAccountant(req.params.id, instId);
    await logAudit({
        instituteId: instId, userId: req.user.id, action: 'update_accountant', entityType: 'user', entityId: req.params.id,
        oldValues: { name: before.name, phone: before.phone, is_active: before.is_active },
        newValues: { name: after.name, phone: after.phone, is_active: after.is_active },
        req,
    });
    res.json({ success: true, data: { accountant: after } });
}));

// POST /api/accountants/:id/reset-password
router.post('/:id/reset-password', asyncHandler(async (req, res) => {
    const instId = instituteIdFor(req);
    await findAccountant(req.params.id, instId);

    const { password } = req.body;
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
        throw new AppError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400);
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await query(
        `UPDATE users SET password_hash = $1, must_change_password = true, updated_at = NOW()
         WHERE id = $2 AND institute_id = $3 AND role = 'accountant'`,
        [passwordHash, req.params.id, instId]
    );

    await logAudit({ instituteId: instId, userId: req.user.id, action: 'reset_accountant_password', entityType: 'user', entityId: req.params.id, req });
    res.json({ success: true, message: 'Password updated' });
}));

export default router;
