import { Router } from 'express';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, checkFacultyPermission, requirePasswordConfirmation } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import bcrypt from 'bcryptjs';


// Example: Get all students from PostgreSQL
// Add this route if not present
const router = Router();
router.use(authenticate, requireInstitute);

// GET /api/students — list with pagination, search, filter (tenant-scoped)
router.get('/', asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    const { search, class_id, status, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let baseWhere = 'WHERE s.institute_id = $1';
    const params = [instId];

    if (search) {
        params.push(`%${search}%`);
        baseWhere += ` AND (s.name ILIKE $${params.length} OR s.email ILIKE $${params.length} OR s.roll_number ILIKE $${params.length})`;
    }
    if (class_id && class_id !== 'all') {
        params.push(class_id);
        baseWhere += ` AND s.class_id = $${params.length}`;
    }
    if (status && status !== 'all') {
        params.push(status);
        baseWhere += ` AND s.status = $${params.length}`;
    } else {
        baseWhere += ` AND s.status = 'active'`;
    }

    // For teachers, scope to their assigned classes
    if (req.user.role === 'faculty') {
        const teacherResult = await query('SELECT id FROM teachers WHERE user_id = $1', [req.user.id]);
        if (teacherResult.rows[0]) {
            const teacherId = teacherResult.rows[0].id;
            params.push(teacherId);
            baseWhere += ` AND s.class_id IN (SELECT class_id FROM teacher_assignments WHERE teacher_id = $${params.length})`;
        }
    }

    // For students, only see themselves
    if (req.user.role === 'student') {
        params.push(req.user.id);
        baseWhere += ` AND s.user_id = $${params.length}`;
    }

    // For parents, only see their children
    if (req.user.role === 'parent') {
        params.push(req.user.id);
        baseWhere += ` AND s.parent_id = $${params.length}`;
    }

    const countResult = await query(`SELECT COUNT(*) as total FROM students s ${baseWhere}`, params);
    const total = parseInt(countResult.rows[0].total);

    params.push(parseInt(limit));
    params.push(offset);

    const studentsResult = await query(
        `SELECT s.*, c.name as class_name, c.section as class_section, ay.name as academic_year_name
         FROM students s
         LEFT JOIN classes c ON s.class_id = c.id
         LEFT JOIN academic_years ay ON s.academic_year_id = ay.id
         ${baseWhere}
         ORDER BY c.name, c.section, s.roll_number ASC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
    );

    res.json({
        success: true,
        data: {
            students: studentsResult.rows,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total,
                totalPages: Math.ceil(total / parseInt(limit)),
            },
        },
    });
}));

// GET /api/students/me/profile — logged-in student's own full profile
router.get('/me/profile', asyncHandler(async (req, res) => {
    if (req.user.role !== 'student') throw new AppError('Only students can access this endpoint', 403);

    const instId = req.instituteId;
    const { rows } = await query(
        `SELECT s.*, c.name AS class_name, c.section AS class_section, ay.name AS academic_year_name
         FROM students s
         LEFT JOIN classes c ON s.class_id = c.id
         LEFT JOIN academic_years ay ON s.academic_year_id = ay.id
         WHERE s.user_id = $1 AND s.institute_id = $2`,
        [req.user.id, instId]
    );

    if (!rows[0]) throw new AppError('Student profile not found', 404);
    const student = rows[0];

    // Attendance summary
    const attResult = await query(
        `SELECT
            COUNT(*) AS total_days,
            COUNT(*) FILTER (WHERE status = 'present') AS present_count,
            COUNT(*) FILTER (WHERE status = 'absent') AS absent_count,
            COUNT(*) FILTER (WHERE status = 'late') AS late_count,
            ROUND(COUNT(*) FILTER (WHERE status='present')::NUMERIC / NULLIF(COUNT(*),0) * 100, 1) AS percentage
         FROM attendance_records WHERE student_id = $1 AND institute_id = $2`,
        [student.id, instId]
    );

    // Recent exam results
    const examResults = await query(
        `SELECT er.*, e.name AS exam_name, e.total_marks, e.exam_type, sub.name AS subject_name
         FROM exam_results er
         JOIN exams e ON er.exam_id = e.id
         LEFT JOIN subjects sub ON e.subject_id = sub.id
         WHERE er.student_id = $1 AND er.institute_id = $2
         ORDER BY e.exam_date DESC LIMIT 10`,
        [student.id, instId]
    );

    // Fee payment summary
    const feeResult = await query(
        `SELECT
            COUNT(*) AS total_fees,
            COUNT(*) FILTER (WHERE status = 'paid') AS paid_count,
            COUNT(*) FILTER (WHERE status = 'pending' OR status = 'overdue') AS pending_count,
            COALESCE(SUM(amount), 0) AS total_amount,
            COALESCE(SUM(paid_amount), 0) AS total_paid
         FROM fee_payments WHERE student_id = $1 AND institute_id = $2`,
        [student.id, instId]
    );

    // Teacher remarks
    const remarks = await query(
        `SELECT tr.*, t.name AS teacher_name, sub.name AS subject_name
         FROM teacher_remarks tr
         JOIN teachers t ON tr.teacher_id = t.id
         LEFT JOIN subjects sub ON tr.subject_id = sub.id
         WHERE tr.student_id = $1 AND tr.institute_id = $2
         ORDER BY tr.created_at DESC LIMIT 10`,
        [student.id, instId]
    );

    res.json({
        success: true,
        data: {
            student,
            attendance: attResult.rows[0] || {},
            examResults: examResults.rows,
            feeSummary: feeResult.rows[0] || {},
            remarks: remarks.rows,
        },
    });
}));

// GET /api/students/parents — list all parent users for this institute
router.get('/parents', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    const { search } = req.query;

    let whereClause = "WHERE u.institute_id = $1 AND u.role = 'parent' AND u.is_active = true";
    const params = [instId];

    if (search) {
        params.push(`%${search}%`);
        whereClause += ` AND (u.name ILIKE $${params.length} OR u.email ILIKE $${params.length})`;
    }

    const { rows } = await query(
        `SELECT u.id, u.name, u.email, u.phone,
                (SELECT COUNT(*) FROM students s WHERE s.parent_id = u.id) AS linked_children
         FROM users u
         ${whereClause}
         ORDER BY u.name ASC
         LIMIT 100`,
        params
    );

    res.json({ success: true, data: { parents: rows } });
}));

// GET /api/students/:id — full profile with stats
router.get('/:id', asyncHandler(async (req, res) => {
    const { rows } = await query(
        `SELECT s.*, c.name as class_name, c.section as class_section, ay.name as academic_year_name
         FROM students s
         LEFT JOIN classes c ON s.class_id = c.id
         LEFT JOIN academic_years ay ON s.academic_year_id = ay.id
         WHERE s.id = $1`,
        [req.params.id]
    );

    if (!rows[0]) throw new AppError('Student not found', 404);
    if (req.user.role !== 'super_admin' && rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }
    // Students see only themselves, parents only their own children
    if ((req.user.role === 'student' && rows[0].user_id !== req.user.id) ||
        (req.user.role === 'parent' && rows[0].parent_id !== req.user.id)) {
        throw new AppError('Access denied', 403);
    }

    // Get attendance summary
    const attendanceResult = await query(
        `SELECT 
            COUNT(*) FILTER (WHERE status = 'present') as present_count,
            COUNT(*) FILTER (WHERE status = 'absent') as absent_count,
            COUNT(*) FILTER (WHERE status = 'late') as late_count,
            COUNT(*) as total_days
         FROM attendance_records WHERE student_id = $1`,
        [req.params.id]
    );

    // Get recent exam results
    const examResults = await query(
        `SELECT er.*, e.name as exam_name, e.total_marks, e.exam_type, sub.name as subject_name
         FROM exam_results er
         JOIN exams e ON er.exam_id = e.id
         LEFT JOIN subjects sub ON e.subject_id = sub.id
         WHERE er.student_id = $1
         ORDER BY e.exam_date DESC LIMIT 10`,
        [req.params.id]
    );

    // Get remarks
    const remarks = await query(
        `SELECT tr.*, t.name as teacher_name, sub.name as subject_name
         FROM teacher_remarks tr
         JOIN teachers t ON tr.teacher_id = t.id
         LEFT JOIN subjects sub ON tr.subject_id = sub.id
         WHERE tr.student_id = $1
         ORDER BY tr.created_at DESC LIMIT 10`,
        [req.params.id]
    );

    const att = attendanceResult.rows[0];

    res.json({
        success: true,
        data: {
            student: {
                ...rows[0],
                attendance_summary: {
                    present: parseInt(att.present_count),
                    absent: parseInt(att.absent_count),
                    late: parseInt(att.late_count),
                    total: parseInt(att.total_days),
                    percentage: att.total_days > 0 ? Math.round((parseInt(att.present_count) / parseInt(att.total_days)) * 100) : 0,
                },
                recent_exam_results: examResults.rows,
                recent_remarks: remarks.rows,
            },
        },
    });
}));

// POST /api/students/bulk — create multiple students at once
router.post('/bulk', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
    const { students } = req.body;

    if (!Array.isArray(students) || students.length === 0) {
        throw new AppError('An array of students is required', 400);
    }

    const { randomUUID } = await import('crypto');
    const client = await getClient();

    try {
        await client.query('BEGIN');

        // Get current academic year
        const ayResult = await client.query('SELECT id FROM academic_years WHERE institute_id = $1 AND is_current = true', [instId]);
        if (!ayResult.rows[0]) throw new AppError('No current academic year found', 404);
        const ayId = ayResult.rows[0].id;

        let successCount = 0;
        let errors = [];

        for (const [index, student] of students.entries()) {
            const { name, email, roll_number, class_id, admission_date, date_of_birth, gender, address, phone, blood_group, ai_plan_enabled, parent_name, parent_email, parent_phone } = student;

            if (!name || !email || !roll_number) {
                errors.push({ row: index + 1, error: 'Name, email, and roll number are required' });
                continue;
            }

            // Check if roll number already exists in class
            if (class_id) {
                const rollCheck = await client.query('SELECT id FROM students WHERE class_id = $1 AND roll_number = $2 AND institute_id = $3', [class_id, roll_number, instId]);
                if (rollCheck.rows[0]) {
                    errors.push({ row: index + 1, error: `Roll number ${roll_number} already exists in this class` });
                    continue;
                }
            }

            // Check if email already exists in institute
            const emailCheck = await client.query('SELECT id FROM students WHERE email = $1 AND institute_id = $2', [email, instId]);
            if (emailCheck.rows[0]) {
                errors.push({ row: index + 1, error: `Email ${email} already exists` });
                continue;
            }

            const studentId = `s_${randomUUID().replace(/-/g, '').substring(0, 8)}`;
            // Savepoint per row: one bad row (e.g. a date like 15/08/2008) must not abort the rest
            await client.query('SAVEPOINT import_row');
            try {
                await client.query(
                    `INSERT INTO students (id, institute_id, academic_year_id, class_id, name, email, roll_number,
                                            admission_date, date_of_birth, gender, address, phone, blood_group, ai_plan_enabled,
                                            parent_name, parent_email, parent_phone)
                                            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
                    [studentId, instId, ayId, class_id || null, name, email, roll_number,
                                                admission_date || null, date_of_birth || null, gender || null, address || null, phone || null, blood_group || null, ai_plan_enabled === true,
                                                parent_name || null, parent_email || null, parent_phone || null]
                );
                await client.query('RELEASE SAVEPOINT import_row');
                successCount++;
            } catch (err) {
                await client.query('ROLLBACK TO SAVEPOINT import_row');
                const reason = err.code === '22007' || err.code === '22008' ? 'Invalid date (use YYYY-MM-DD)'
                    : err.code === '23503' ? 'Class not found' : 'Failed to import student';
                errors.push({ row: index + 1, error: reason });
            }
        }

        if (successCount === 0 && errors.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'All imports failed', errors });
        }

        await client.query('COMMIT');

        await logAudit({ instituteId: instId, userId: req.user.id, action: 'bulk_create', entityType: 'student', newValues: { successCount, errorCount: errors.length }, req });

        res.status(201).json({ success: true, message: `Successfully imported ${successCount} students.`, errors });
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}));

// POST /api/students — create student (admin/teacher)
router.post('/', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
    const { name, email, roll_number, class_id, admission_date, date_of_birth, gender, address, phone,
        parent_name, parent_email, parent_phone, blood_group, ai_plan_enabled, create_login, password } = req.body;

    if (!name || !email || !roll_number) {
        throw new AppError('Name, email, and roll number are required', 400);
    }

    // Teachers may add students only to classes they're allowed to manage
    if (req.user.role === 'faculty') {
        if (!class_id || !(await checkFacultyPermission(req, class_id, 'manage_students'))) {
            throw new AppError('You do not have permission to add students to this class. Please contact the Institute Admin.', 403);
        }
    }

    const { randomUUID } = await import('crypto');
    const client = await getClient();

    try {
        await client.query('BEGIN');

        // Get current academic year
        const ayResult = await client.query('SELECT id FROM academic_years WHERE institute_id = $1 AND is_current = true', [instId]);
        if (!ayResult.rows[0]) throw new AppError('No current academic year found', 404);
        const ayId = ayResult.rows[0].id;

        let userId = null;

        // Optionally create a user login for the student
        if (create_login) {
            if (!password || password.length < 8) {
                throw new AppError('Password is required and must be at least 8 characters when creating login', 400);
            }
            userId = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
            const passwordHash = bcrypt.hashSync(password, 12);
            await client.query(
                'INSERT INTO users (id, institute_id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, $5, $6)',
                [userId, instId, name, email, passwordHash, 'student']
            );
        }

        // Create parent login if parent details provided and create_login enabled
        let parentUserId = null;
        // (skipped when the parent email is the student's own: one email can hold only one login)
        if (create_login && parent_email && parent_email.trim().toLowerCase() !== email.trim().toLowerCase()) {
            const existingParent = await client.query(
                'SELECT id, role FROM users WHERE LOWER(email) = LOWER($1) AND institute_id = $2',
                [parent_email, instId]
            );
            if (existingParent.rows[0]) {
                // Reuse a parent login (siblings); never link to a staff/student login
                if (existingParent.rows[0].role === 'parent') parentUserId = existingParent.rows[0].id;
            } else {
                parentUserId = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
                const parentHash = bcrypt.hashSync(password, 12);
                await client.query(
                    'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                    [parentUserId, instId, parent_name || `Parent of ${name}`, parent_email, parentHash, 'parent', parent_phone || null]
                );
            }
        }

        const studentId = `s_${randomUUID().replace(/-/g, '').substring(0, 8)}`;
        await client.query(
            `INSERT INTO students (id, user_id, institute_id, academic_year_id, class_id, name, email, roll_number,
             admission_date, date_of_birth, gender, address, phone, parent_id, parent_name, parent_email, parent_phone, blood_group)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
            [studentId, userId, instId, ayId, class_id || null, name, email, roll_number,
                admission_date || null, date_of_birth || null, gender || null, address || null, phone || null,
                parentUserId, parent_name || null, parent_email || null, parent_phone || null, blood_group || null]
        );

        if (ai_plan_enabled === true) {
            await client.query(
                'UPDATE students SET ai_plan_enabled = true WHERE id = $1',
                [studentId]
            );
        }

        await client.query('COMMIT');

        await logAudit({ instituteId: instId, userId: req.user.id, action: 'create', entityType: 'student', entityId: studentId, newValues: { name, email, roll_number, class_id }, req });

        const result = await query(
            `SELECT s.*, c.name as class_name, c.section as class_section FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = $1`,
            [studentId]
        );
        res.status(201).json({ success: true, data: { student: result.rows[0] } });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error instanceof AppError) throw error;
        if (error.code === '23505') {
            if (error.constraint?.startsWith('users')) {
                throw new AppError('A login with this email already exists. Use a different email or untick "create login".', 409);
            }
            if (error.constraint?.includes('roll')) {
                throw new AppError('This roll number is already used in this class (possibly by a deleted student). Use a different roll number.', 409);
            }
            throw new AppError('A student with these details already exists', 409);
        }
        throw new AppError('Failed to create student', 500);
    } finally {
        client.release();
    }
}));

// PUT /api/students/:id
router.put('/:id', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
    const existingResult = await query('SELECT * FROM students WHERE id = $1', [req.params.id]);
    if (!existingResult.rows[0]) throw new AppError('Student not found', 404);
    if (req.user.role !== 'super_admin' && existingResult.rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    const e = existingResult.rows[0];

    // Restrict faculty edits via new dynamic permissions matrix
    if (req.user.role === 'faculty') {
        const hasPermission = await checkFacultyPermission(req, e.class_id, 'manage_students');
        if (!hasPermission) {
            throw new AppError('You do not have permission to edit students in this class. Please contact the Institute Admin.', 403);
        }
    }

    const { name, email, roll_number, class_id, admission_date, date_of_birth, gender, address, phone,
        parent_name, parent_email, parent_phone, blood_group, status, ai_plan_enabled } = req.body;

    await query(
        `UPDATE students SET name = $1, email = $2, roll_number = $3, class_id = $4, 
         admission_date = $5, date_of_birth = $6, gender = $7, address = $8, phone = $9,
         parent_name = $10, parent_email = $11, parent_phone = $12, blood_group = $13, 
         status = $14, ai_plan_enabled = $15, updated_at = NOW() WHERE id = $16`,
        [
            name || e.name, email || e.email, roll_number || e.roll_number, class_id ?? e.class_id,
            admission_date ?? e.admission_date, date_of_birth ?? e.date_of_birth, gender ?? e.gender,
            address ?? e.address, phone ?? e.phone, parent_name ?? e.parent_name,
            parent_email ?? e.parent_email, parent_phone ?? e.parent_phone,
            blood_group ?? e.blood_group, status || e.status,
            ai_plan_enabled === undefined ? e.ai_plan_enabled : ai_plan_enabled,
            req.params.id,
        ]
    );

    // Keep the student's login in step (name, email, active/inactive)
    if (e.user_id) {
        try {
            await query(
                'UPDATE users SET name = $1, email = $2, is_active = $3, updated_at = NOW() WHERE id = $4',
                [name || e.name, (email || e.email).trim().toLowerCase(), (status || e.status) === 'active', e.user_id]
            );
        } catch (err) {
            if (err.code === '23505') throw new AppError('Student saved, but another login already uses this email, so the login email was not changed.', 409);
            throw err;
        }
    }

    await logAudit({ instituteId: e.institute_id, userId: req.user.id, action: 'update', entityType: 'student', entityId: req.params.id, oldValues: e, newValues: req.body, req });

    const result = await query(
        `SELECT s.*, c.name as class_name, c.section as class_section FROM students s LEFT JOIN classes c ON s.class_id = c.id WHERE s.id = $1`,
        [req.params.id]
    );
    res.json({ success: true, data: { student: result.rows[0] } });
}));

// DELETE /api/students/:id (soft delete — deactivate)
router.delete('/:id', authorize('institute_admin', 'super_admin'), requirePasswordConfirmation, asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM students WHERE id = $1', [req.params.id]);
    if (!rows[0]) throw new AppError('Student not found', 404);
    if (req.user.role !== 'super_admin' && rows[0].institute_id !== req.instituteId) {
        throw new AppError('Access denied', 403);
    }

    await query('UPDATE students SET status = $1, updated_at = NOW() WHERE id = $2', ['inactive', req.params.id]);
    // Also deactivate the user login
    if (rows[0].user_id) {
        await query('UPDATE users SET is_active = false, updated_at = NOW() WHERE id = $1', [rows[0].user_id]);
    }

    await logAudit({ instituteId: rows[0].institute_id, userId: req.user.id, action: 'deactivate', entityType: 'student', entityId: req.params.id, req });

    res.json({ success: true, message: 'Student deactivated' });
}));

// PUT /api/students/:id/link-parent — link a parent user to a student
router.put('/:id/link-parent', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
    const { parent_user_id } = req.body;
    if (!parent_user_id) throw new AppError('parent_user_id required', 400);

    const student = await query('SELECT * FROM students WHERE id = $1 AND institute_id = $2', [req.params.id, instId]);
    if (!student.rows[0]) throw new AppError('Student not found', 404);

    const parent = await query("SELECT * FROM users WHERE id = $1 AND role = 'parent' AND institute_id = $2", [parent_user_id, instId]);
    if (!parent.rows[0]) throw new AppError('Parent user not found in this institute', 404);

    await query(
        'UPDATE students SET parent_id = $1, parent_name = $2, parent_email = $3, parent_phone = $4, updated_at = NOW() WHERE id = $5',
        [parent_user_id, parent.rows[0].name, parent.rows[0].email, parent.rows[0].phone, req.params.id]
    );

    const { rows } = await query('SELECT * FROM students WHERE id = $1', [req.params.id]);
    await logAudit({ instituteId: instId, userId: req.user.id, action: 'link_parent', entityType: 'student', entityId: req.params.id, newValues: { parent_user_id }, req });
    res.json({ success: true, data: { student: rows[0] } });
}));

// DELETE /api/students/:id/link-parent — unlink a parent from a student
router.delete('/:id/link-parent', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    const student = await query('SELECT * FROM students WHERE id = $1 AND institute_id = $2', [req.params.id, instId]);
    if (!student.rows[0]) throw new AppError('Student not found', 404);

    await query(
        'UPDATE students SET parent_id = NULL, updated_at = NOW() WHERE id = $1',
        [req.params.id]
    );

    await logAudit({ instituteId: instId, userId: req.user.id, action: 'unlink_parent', entityType: 'student', entityId: req.params.id, req });
    res.json({ success: true, message: 'Parent unlinked from student' });
}));

export default router;
