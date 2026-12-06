import { Router } from 'express';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, requirePasswordConfirmation } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import bcrypt from 'bcryptjs';

const router = Router();
router.use(authenticate, requireInstitute);

// GET /api/teachers
router.get('/', asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    const { search, status } = req.query;

    let sql = `SELECT t.*, 
               (SELECT json_agg(json_build_object('id', ta.id, 'class_id', ta.class_id, 'subject_id', ta.subject_id, 'is_class_teacher', ta.is_class_teacher, 'class_name', c.name, 'section', c.section, 'subject_name', sub.name))
                FROM teacher_assignments ta 
                JOIN classes c ON ta.class_id = c.id 
                JOIN subjects sub ON ta.subject_id = sub.id
                WHERE ta.teacher_id = t.id) as assignments
               FROM teachers t WHERE t.institute_id = $1`;
    const params = [instId];

    if (search) {
        params.push(`%${search}%`);
        sql += ` AND (t.name ILIKE $${params.length} OR t.email ILIKE $${params.length} OR t.subject_specialization ILIKE $${params.length})`;
    }
    // status=all → every status; no status → active only (what other screens expect)
    if (status && status !== 'all') {
        params.push(status);
        sql += ` AND t.status = $${params.length}`;
    } else if (!status) {
        sql += ` AND t.status = 'active'`;
    }

    sql += ' ORDER BY t.name ASC';
    const { rows } = await query(sql, params);
    res.json({ success: true, data: { teachers: rows } });
}));

// GET /api/teachers/:id
router.get('/:id', asyncHandler(async (req, res) => {
    const { rows } = await query(
        `SELECT t.* FROM teachers t WHERE t.id = $1`,
        [req.params.id]
    );
    if (!rows[0]) throw new AppError('Teacher not found', 404);
    if (req.user.role !== 'super_admin' && rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    // Get assignments
    const assignments = await query(
        `SELECT ta.*, c.name as class_name, c.section, sub.name as subject_name
         FROM teacher_assignments ta
         JOIN classes c ON ta.class_id = c.id
         JOIN subjects sub ON ta.subject_id = sub.id
         WHERE ta.teacher_id = $1`,
        [req.params.id]
    );

    res.json({
        success: true,
        data: { teacher: { ...rows[0], assignments: assignments.rows } },
    });
}));

// POST /api/teachers
router.post('/', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
    const { name, email, phone, subject_specialization, qualification, experience_years, create_login, password } = req.body;

    if (!name || !email) throw new AppError('Name and email are required', 400);

    const { randomUUID } = await import('crypto');
    const client = await getClient();

    try {
        await client.query('BEGIN');

        let userId = null;
        if (create_login !== false) {
            if (!password || password.length < 8) {
                throw new AppError('Password is required and must be at least 8 characters when creating login', 400);
            }
            userId = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
            const passwordHash = bcrypt.hashSync(password, 12);
            await client.query(
                'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
                [userId, instId, name, email, passwordHash, 'faculty', phone || null]
            );
        }

        const teacherId = `t_${randomUUID().replace(/-/g, '').substring(0, 8)}`;
        await client.query(
            `INSERT INTO teachers (id, user_id, institute_id, name, email, phone, subject_specialization, qualification, experience_years) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [teacherId, userId, instId, name, email, phone || null, subject_specialization || null, qualification || null, experience_years || 0]
        );

        await client.query('COMMIT');

        await logAudit({ instituteId: instId, userId: req.user.id, action: 'create', entityType: 'teacher', entityId: teacherId, newValues: { name, email }, req });

        const result = await query('SELECT * FROM teachers WHERE id = $1', [teacherId]);
        res.status(201).json({ success: true, data: { teacher: result.rows[0] } });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error instanceof AppError) throw error;
        if (error.message?.includes('unique') || error.message?.includes('duplicate')) {
            throw new AppError('A teacher with this email already exists', 409);
        }
        throw new AppError('Failed to create teacher', 500);
    } finally {
        client.release();
    }
}));

// PUT /api/teachers/:id
router.put('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const existing = await query('SELECT * FROM teachers WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) throw new AppError('Teacher not found', 404);
    if (req.user.role !== 'super_admin' && existing.rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    const e = existing.rows[0];
    const { name, email, phone, subject_specialization, qualification, experience_years, status } = req.body;

    await query(
        `UPDATE teachers SET name = $1, email = $2, phone = $3, subject_specialization = $4,
         qualification = $5, experience_years = $6, status = $7, updated_at = NOW() WHERE id = $8`,
        [name || e.name, email || e.email, phone ?? e.phone, subject_specialization ?? e.subject_specialization,
        qualification ?? e.qualification, experience_years ?? e.experience_years, status || e.status, req.params.id]
    );

    // Keep the teacher's login in step (name, email; inactive = can't sign in)
    if (e.user_id) {
        try {
            await query(
                'UPDATE users SET name = $1, email = $2, is_active = $3, updated_at = NOW() WHERE id = $4',
                [name || e.name, (email || e.email).trim().toLowerCase(), (status || e.status) !== 'inactive', e.user_id]
            );
        } catch (err) {
            if (err.code === '23505') throw new AppError('Teacher saved, but another login already uses this email, so the login email was not changed.', 409);
            throw err;
        }
    }

    await logAudit({ instituteId: e.institute_id, userId: req.user.id, action: 'update', entityType: 'teacher', entityId: req.params.id, oldValues: e, newValues: req.body, req });

    const result = await query('SELECT * FROM teachers WHERE id = $1', [req.params.id]);
    res.json({ success: true, data: { teacher: result.rows[0] } });
}));

// POST /api/teachers/:id/assign — Assign teacher to class-subject
router.post('/:id/assign', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const { class_id, subject_id, is_class_teacher } = req.body;
    if (!class_id || !subject_id) throw new AppError('class_id and subject_id required', 400);

    const teacher = await query('SELECT * FROM teachers WHERE id = $1', [req.params.id]);
    if (!teacher.rows[0]) throw new AppError('Teacher not found', 404);
    if (req.user.role !== 'super_admin' && teacher.rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    const owned = await query(
        `SELECT (SELECT 1 FROM classes WHERE id = $1 AND institute_id = $3) AS cls, (SELECT 1 FROM subjects WHERE id = $2 AND institute_id = $3) AS sub`,
        [class_id, subject_id, teacher.rows[0].institute_id]
    );
    if (!owned.rows[0].cls || !owned.rows[0].sub) throw new AppError('Class or subject not found', 404);

    // Use the class's academic year so the assignment matches that class (and the upsert finds it)
    const ayResult = await query('SELECT academic_year_id FROM classes WHERE id = $1', [class_id]);
    const ayId = ayResult.rows[0]?.academic_year_id;
    if (!ayId) throw new AppError('This class has no academic year', 400);

    const { randomUUID } = await import('crypto');
    await query(
        `INSERT INTO teacher_assignments (id, teacher_id, class_id, subject_id, academic_year_id, institute_id, is_class_teacher)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (teacher_id, class_id, subject_id, academic_year_id) 
         DO UPDATE SET is_class_teacher = $7`,
        [`ta_${randomUUID().replace(/-/g, '').substring(0, 10)}`, req.params.id, class_id, subject_id, ayId, teacher.rows[0].institute_id, is_class_teacher || false]
    );

    // Link the subject to the class too: the timetable and syllabus subject
    // pickers list a class's subjects from class_subjects.
    await query(
        `INSERT INTO class_subjects (id, class_id, subject_id, teacher_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (class_id, subject_id)
         DO UPDATE SET teacher_id = COALESCE(class_subjects.teacher_id, EXCLUDED.teacher_id)`,
        [`cs_${randomUUID().replace(/-/g, '').substring(0, 10)}`, class_id, subject_id, req.params.id]
    );

    // If is_class_teacher, also update the class record
    if (is_class_teacher) {
        await query('UPDATE teacher_assignments SET is_class_teacher = false WHERE class_id = $1 AND teacher_id <> $2', [class_id, req.params.id]);
        await query('UPDATE classes SET class_teacher_id = $1 WHERE id = $2', [req.params.id, class_id]);
    }

    res.json({ success: true, message: 'Teacher assigned' });
}));

// DELETE /api/teachers/:id/assign/:assignmentId — remove one class/subject assignment
router.delete('/:id/assign/:assignmentId', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const found = await query(
        `SELECT ta.*, t.institute_id AS teacher_institute FROM teacher_assignments ta
         JOIN teachers t ON t.id = ta.teacher_id
         WHERE ta.id = $1 AND ta.teacher_id = $2`,
        [req.params.assignmentId, req.params.id]
    );
    const row = found.rows[0];
    if (!row) throw new AppError('Assignment not found', 404);
    if (req.user.role !== 'super_admin' && row.teacher_institute !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    await query('DELETE FROM teacher_assignments WHERE id = $1', [row.id]);
    // Stop showing them as the class teacher if no class-teacher assignment is left for that class
    const stillClassTeacher = await query(
        'SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 AND is_class_teacher = true LIMIT 1',
        [req.params.id, row.class_id]
    );
    if (!stillClassTeacher.rows[0]) {
        await query('UPDATE classes SET class_teacher_id = NULL WHERE id = $1 AND class_teacher_id = $2', [row.class_id, req.params.id]);
    }
    await query('UPDATE class_subjects SET teacher_id = NULL WHERE class_id = $1 AND subject_id = $2 AND teacher_id = $3', [row.class_id, row.subject_id, req.params.id]);

    res.json({ success: true, message: 'Assignment removed' });
}));

// POST /api/teachers/:id/login — create the teacher's login or set a new password.
// Returns the password once so the admin can share it (no email/SMS service).
router.post('/:id/login', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM teachers WHERE id = $1', [req.params.id]);
    const t = rows[0];
    if (!t) throw new AppError('Teacher not found', 404);
    if (req.user.role !== 'super_admin' && t.institute_id !== req.instituteId) throw new AppError('Access denied', 403);
    if (t.status === 'inactive') throw new AppError('This teacher is inactive. Set them to Active first.', 400);
    if (!t.email) throw new AppError("Add the teacher's email first (it is their login ID)", 400);

    const letters = (String(t.name).replace(/[^a-zA-Z]/g, '') || 'Teacher').slice(0, 4).padEnd(4, 'x');
    const { randomInt, randomUUID } = await import('crypto');
    const password = (req.body?.password || '').trim() || `${letters[0].toUpperCase()}${letters.slice(1).toLowerCase()}@${randomInt(1000, 10000)}`;
    if (password.length < 8) throw new AppError('Password must be at least 8 characters', 400);
    const hash = bcrypt.hashSync(password, 12);

    let loginId = null, created = false;
    if (t.user_id) {
        const u = await query('UPDATE users SET password_hash = $1, must_change_password = true, is_active = true, updated_at = NOW() WHERE id = $2 RETURNING email', [hash, t.user_id]);
        loginId = u.rows[0]?.email || null;
    }
    if (!loginId) {
        const existing = (await query('SELECT id, role, email FROM users WHERE LOWER(email) = LOWER($1) AND institute_id = $2', [t.email, t.institute_id])).rows[0];
        if (existing && existing.role !== 'faculty') throw new AppError('Another account already uses this email. Change the teacher\'s email first.', 409);
        let userId = existing?.id;
        if (existing) {
            await query('UPDATE users SET password_hash = $1, must_change_password = true, is_active = true, updated_at = NOW() WHERE id = $2', [hash, userId]);
            loginId = existing.email;
        } else {
            userId = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
            loginId = t.email.trim().toLowerCase();
            await query(
                'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
                [userId, t.institute_id, t.name, loginId, hash, 'faculty', t.phone || null]
            );
        }
        await query('UPDATE teachers SET user_id = $1, updated_at = NOW() WHERE id = $2', [userId, t.id]);
        created = true;
    }

    await logAudit({ instituteId: t.institute_id, userId: req.user.id, action: created ? 'create_login' : 'reset_password', entityType: 'teacher', entityId: t.id, req });
    res.json({ success: true, data: { credentials: { role: 'faculty', name: t.name, login_id: loginId, password, created, phone: t.phone || null, parent_phone: null, parent_login: null } } });
}));

// DELETE /api/teachers/:id (soft delete; needs the admin's password)
// The teacher record is kept for history (remarks), but the login is disabled and
// the teacher is removed from every class/subject assignment and timetable period.
router.delete('/:id', authorize('institute_admin', 'super_admin'), requirePasswordConfirmation, asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM teachers WHERE id = $1', [req.params.id]);
    if (!rows[0]) throw new AppError('Teacher not found', 404);
    if (req.user.role !== 'super_admin' && rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    await query('UPDATE teachers SET status = $1, updated_at = NOW() WHERE id = $2', ['inactive', req.params.id]);
    if (rows[0].user_id) {
        await query('UPDATE users SET is_active = false, updated_at = NOW() WHERE id = $1', [rows[0].user_id]);
    }
    await query('DELETE FROM teacher_assignments WHERE teacher_id = $1', [req.params.id]);
    await query('UPDATE classes SET class_teacher_id = NULL WHERE class_teacher_id = $1', [req.params.id]);
    await query('UPDATE class_subjects SET teacher_id = NULL WHERE teacher_id = $1', [req.params.id]);
    // Periods stay on the timetable but show no teacher until someone else is picked
    await query('UPDATE timetable SET teacher_id = NULL, updated_at = NOW() WHERE teacher_id = $1', [req.params.id]);

    await logAudit({ instituteId: rows[0].institute_id, userId: req.user.id, action: 'deactivate', entityType: 'teacher', entityId: req.params.id, req });

    res.json({ success: true, message: 'Teacher deactivated' });
}));

export default router;
