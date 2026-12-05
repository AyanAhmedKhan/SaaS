import { Router } from 'express';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, requirePasswordConfirmation } from '../middleware/auth.js';
import { asyncHandler, AppError } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// ── GET /api/subjects ──
router.get('/', asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    const { rows } = await query(
        'SELECT * FROM subjects WHERE institute_id = $1 ORDER BY name',
        [instId]
    );
    res.json({ success: true, data: { subjects: rows } });
}));

// ── GET /api/subjects/by-class/:classId ──
router.get('/by-class/:classId', asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    
    // A class's subjects come from class_subjects and from teacher assignments
    // (assigning a teacher to a class + subject is how admins link them).
    const linked = `
        SELECT cs.class_id, cs.subject_id, cs.teacher_id, cs.periods_per_week FROM class_subjects cs
        UNION ALL
        SELECT ta.class_id, ta.subject_id, ta.teacher_id, NULL FROM teacher_assignments ta`;
    let sql = `SELECT DISTINCT ON (s.name, s.id) s.*, l.teacher_id, l.periods_per_week, t.name as teacher_name
         FROM (${linked}) l
         JOIN subjects s ON l.subject_id = s.id
         LEFT JOIN teachers t ON l.teacher_id = t.id
         WHERE l.class_id = $1 AND s.is_active = true AND s.institute_id = $2`;
    const params = [req.params.classId, instId];

    // For class/subject teachers, only show subjects they teach
    let teacherId = null;
    if (req.user.role === 'faculty') {
        const teacherResult = await query('SELECT id FROM teachers WHERE user_id = $1 AND institute_id = $2', [req.user.id, instId]);
        teacherId = teacherResult.rows[0]?.id || null;
        if (teacherId) {
            params.push(teacherId);
            sql += ` AND l.teacher_id = $${params.length}`;
        }
    }

    sql += ' ORDER BY s.name, s.id, l.teacher_id NULLS LAST';

    let { rows } = await query(sql, params);

    // Nothing linked to this class yet: admins may pick from all active subjects
    if (rows.length === 0 && req.user.role !== 'faculty') {
        ({ rows } = await query(
            'SELECT s.*, NULL AS teacher_id, NULL AS periods_per_week, NULL AS teacher_name FROM subjects s WHERE s.institute_id = $1 AND s.is_active = true ORDER BY s.name',
            [instId]
        ));
    }
    res.json({ success: true, data: { subjects: rows } });
}));

// ── POST /api/subjects ──
router.post('/', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
    const { name, code, description } = req.body;
    if (!name) throw new AppError('Subject name is required', 400);

    const { randomUUID } = await import('crypto');
    const id = `sub_${randomUUID().replace(/-/g, '').substring(0, 10)}`;

    await query(
        'INSERT INTO subjects (id, institute_id, name, code, description) VALUES ($1, $2, $3, $4, $5)',
        [id, instId, name, code || null, description || null]
    );

    await logAudit({ instituteId: instId, userId: req.user.id, action: 'create', entityType: 'subject', entityId: id, newValues: req.body, req });

    const { rows } = await query('SELECT * FROM subjects WHERE id = $1', [id]);
    res.status(201).json({ success: true, data: { subject: rows[0] } });
}));

// ── PUT /api/subjects/:id ──
router.put('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const { name, code, description, is_active } = req.body;
    const existing = await query('SELECT * FROM subjects WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) throw new AppError('Subject not found', 404);
    if (req.user.role !== 'super_admin' && existing.rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    await query(
        `UPDATE subjects SET name = COALESCE($1, name), code = COALESCE($2, code), 
         description = COALESCE($3, description), is_active = COALESCE($4, is_active) WHERE id = $5`,
        [name, code, description, is_active, req.params.id]
    );

    const { rows } = await query('SELECT * FROM subjects WHERE id = $1', [req.params.id]);
    res.json({ success: true, data: { subject: rows[0] } });
}));

// ── POST /api/subjects/assign – Assign subject to class with teacher ──
router.post('/assign', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const { class_id, subject_id, teacher_id, periods_per_week } = req.body;
    if (!class_id || !subject_id) throw new AppError('class_id and subject_id required', 400);

    const { randomUUID } = await import('crypto');
    const id = `cs_${randomUUID().replace(/-/g, '').substring(0, 10)}`;

    await query(
        `INSERT INTO class_subjects (id, class_id, subject_id, teacher_id, periods_per_week) 
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (class_id, subject_id) DO UPDATE SET teacher_id = $4, periods_per_week = $5`,
        [id, class_id, subject_id, teacher_id || null, periods_per_week || 5]
    );

    res.json({ success: true, message: 'Subject assigned to class' });
}));

// ── DELETE /api/subjects/:id ── (permanent; needs the admin's password)
// Removes the subject with its class links, teacher assignments, timetable slots
// and syllabus topics. Refuses if exams, attendance, assignments or remarks
// were recorded against it; those subjects can be marked inactive instead.
router.delete('/:id', authorize('institute_admin', 'super_admin'), requirePasswordConfirmation, asyncHandler(async (req, res) => {
    const existing = await query('SELECT * FROM subjects WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) throw new AppError('Subject not found', 404);
    if (req.user.role !== 'super_admin' && existing.rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    const client = await getClient();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM timetable WHERE subject_id = $1', [req.params.id]);
        await client.query('DELETE FROM syllabus WHERE subject_id = $1', [req.params.id]);
        await client.query('DELETE FROM subjects WHERE id = $1', [req.params.id]); // class_subjects, teacher_assignments cascade
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.code === '23503') {
            throw new AppError('This subject already has exams, attendance or assignments recorded, so it can\'t be deleted. Mark it Inactive instead.', 409);
        }
        throw error;
    } finally {
        client.release();
    }

    await logAudit({ instituteId: existing.rows[0].institute_id, userId: req.user.id, action: 'delete', entityType: 'subject', entityId: req.params.id, oldValues: { name: existing.rows[0].name }, req });
    res.json({ success: true, message: 'Subject deleted' });
}));

export default router;
