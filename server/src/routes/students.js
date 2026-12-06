import { Router } from 'express';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, checkFacultyPermission, requirePasswordConfirmation } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';
import bcrypt from 'bcryptjs';
import { randomInt, randomUUID as uuid } from 'crypto';

/** Easy-to-share password: first 4 letters of the name + @ + 4 digits, e.g. "Arju@4821". */
export function generatePassword(name = '') {
    const letters = (String(name).replace(/[^a-zA-Z]/g, '') || 'Student').slice(0, 4).padEnd(4, 'x');
    return `${letters[0].toUpperCase()}${letters.slice(1).toLowerCase()}@${randomInt(1000, 10000)}`;
}

/**
 * Default student password the office can tell without looking it up:
 * first name + date of birth (DDMMYYYY), e.g. "rahul15082010";
 * without a DOB: first name + father's first name, e.g. "rahulsuresh";
 * otherwise (or if shorter than 8) a random one. All lowercase.
 * Students must set their own password at first login.
 */
export function defaultStudentPassword({ name, date_of_birth, parent_name } = {}) {
    const first = (v) => String(v || '').trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z]/g, '');
    const n = first(name);
    const m = String(date_of_birth || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    const candidate = n && m ? `${n}${m[3]}${m[2]}${m[1]}` : (n && first(parent_name) ? `${n}${first(parent_name)}` : '');
    return candidate.length >= 8 ? candidate : generatePassword(name);
}

/** Accept Indian-style dates from spreadsheets (15/08/2010, 15-08-2010) as YYYY-MM-DD. */
function normalizeDate(v) {
    if (!v) return v;
    const m = String(v).trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : String(v).trim();
}

/**
 * Give the parent a login with its own generated password (not the child's, so the
 * child can't sign in as the parent) unless the parent email is missing, is the
 * student's own email, or already belongs to a non-parent account.
 * An existing parent login (sibling) is reused and its password is left unchanged.
 */
async function ensureParentLogin(client, { instId, studentEmail, studentName, parent_name, parent_email, parent_phone }) {
    if (!parent_email || parent_email.trim().toLowerCase() === String(studentEmail).trim().toLowerCase()) return null;
    const existing = await client.query(
        'SELECT id, role, email FROM users WHERE LOWER(email) = LOWER($1) AND institute_id = $2',
        [parent_email.trim(), instId]
    );
    if (existing.rows[0]) {
        return existing.rows[0].role === 'parent'
            ? { userId: existing.rows[0].id, login_id: existing.rows[0].email, password: null, existing: true }
            : null;
    }
    const password = generatePassword(parent_name || 'Parent');
    const userId = `u_${uuid().replace(/-/g, '').substring(0, 10)}`;
    await client.query(
        'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
        [userId, instId, parent_name || `Parent of ${studentName}`, parent_email.trim().toLowerCase(), bcrypt.hashSync(password, 10), 'parent', parent_phone || null]
    );
    return { userId, login_id: parent_email.trim().toLowerCase(), password, existing: false };
}

const router = Router();
router.use(authenticate, requireInstitute);

// GET /api/students — list with pagination, search, filter (tenant-scoped)
router.get('/', asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
    const { search, class_id, status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;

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
    // status=all → every status; no status → active only (what other screens expect)
    if (status && status !== 'all') {
        params.push(status);
        baseWhere += ` AND s.status = $${params.length}`;
    } else if (!status) {
        baseWhere += ` AND s.status = 'active'`;
    }

    // For teachers, scope to the classes they teach: assigned, class teacher,
    // subject teacher, or on the timetable (e.g. a period they take attendance for)
    // (no teacher profile → no students)
    if (req.user.role === 'faculty') {
        const teacherResult = await query('SELECT id FROM teachers WHERE user_id = $1', [req.user.id]);
        params.push(teacherResult.rows[0]?.id || null);
        const t = `$${params.length}`;
        baseWhere += ` AND s.class_id IN (
            SELECT class_id FROM teacher_assignments WHERE teacher_id = ${t}
            UNION SELECT class_id FROM timetable WHERE teacher_id = ${t}
            UNION SELECT class_id FROM class_subjects WHERE teacher_id = ${t}
            UNION SELECT id FROM classes WHERE class_teacher_id = ${t})`;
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

    params.push(limit);
    params.push(offset);

    // s.id last so paging ("Load more") never repeats or skips a student
    const studentsResult = await query(
        `SELECT s.*, c.name as class_name, c.section as class_section, ay.name as academic_year_name
         FROM students s
         LEFT JOIN classes c ON s.class_id = c.id
         LEFT JOIN academic_years ay ON s.academic_year_id = ay.id
         ${baseWhere}
         ORDER BY c.name, c.section, s.roll_number ASC, s.id
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
    );

    res.json({
        success: true,
        data: {
            students: studentsResult.rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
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

    // Fee summary from the fees that apply to the student (due so far, current academic year),
    // same rules as the Fees page. Shared SQL lives in fees.js.
    const { feeDuesSql, money } = await import('./fees.js');
    const feeResult = await query(
        `SELECT
            COUNT(*) AS total_fees,
            COUNT(*) FILTER (WHERE d.pending_amount <= 0) AS paid_count,
            COUNT(*) FILTER (WHERE d.pending_amount > 0) AS pending_count,
            ${money('COALESCE(SUM(d.amount_due), 0)')} AS total_amount,
            ${money('COALESCE(SUM(d.total_paid), 0)')} AS total_paid,
            ${money('COALESCE(SUM(d.pending_amount), 0)')} AS pending_amount
         FROM (${feeDuesSql({ inst: '$2', studentWhere: 's.id = $1' })}) d`,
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
    const { students, create_logins } = req.body;

    if (!Array.isArray(students) || students.length === 0) {
        throw new AppError('An array of students is required', 400);
    }
    const credentials = [];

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

        // Let the CSV name the class ("10th A", "10th-A", "10th") instead of an internal id
        const { rows: classRows } = await client.query(
            `SELECT c.id, c.name, c.section, c.academic_year_id FROM classes c JOIN academic_years ay ON ay.id = c.academic_year_id
             WHERE c.institute_id = $1 AND COALESCE(ay.is_archived, false) = false`, [instId]);
        // A student belongs to their class's academic year (falls back to the current year)
        const classYear = new Map(classRows.map(c => [c.id, c.academic_year_id]));
        const classKey = (v) => String(v).trim().toLowerCase().replace(/[\s\-_/]+/g, ' ');
        const classLookup = new Map();
        for (const c of classRows) {
            classLookup.set(c.id, c.id);
            classLookup.set(classKey(`${c.name} ${c.section}`), c.id);
            if (!classLookup.has(classKey(c.name))) classLookup.set(classKey(c.name), c.id);
        }

        for (const [index, student] of students.entries()) {
            // Report the spreadsheet line when the screen sends it (line 2 = first student)
            const rowNo = Number(student._line) || index + 1;
            const rawClass = student.class_id || student.class_name || student.class;
            const class_id = rawClass ? (classLookup.get(String(rawClass).trim()) || classLookup.get(classKey(rawClass))) : null;
            if (rawClass && !class_id) {
                errors.push({ row: rowNo, error: `Class "${rawClass}" not found. Create it first or fix the name.` });
                continue;
            }
            const date_of_birth = normalizeDate(student.date_of_birth);
            const admission_date = normalizeDate(student.admission_date);
            const t = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
            const name = t(student.name), roll_number = t(student.roll_number);
            const email = t(student.email)?.toLowerCase() || null;
            const gender = t(student.gender)?.toLowerCase() || null;
            const address = t(student.address), phone = t(student.phone), blood_group = t(student.blood_group)?.toUpperCase() || null;
            const parent_name = t(student.parent_name), parent_phone = t(student.parent_phone);
            const parent_email = t(student.parent_email)?.toLowerCase() || null;
            const ai_plan_enabled = student.ai_plan_enabled;

            if (!name || !email || !roll_number) {
                errors.push({ row: rowNo, error: 'Name, email, and roll number are required' });
                continue;
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                errors.push({ row: rowNo, error: `"${email}" is not a valid email` });
                continue;
            }

            // Check if roll number already exists in class
            if (class_id) {
                const rollCheck = await client.query('SELECT id FROM students WHERE class_id = $1 AND roll_number = $2 AND institute_id = $3', [class_id, roll_number, instId]);
                if (rollCheck.rows[0]) {
                    errors.push({ row: rowNo, error: `Roll number ${roll_number} already exists in this class` });
                    continue;
                }
            }

            // Check if email already exists in institute
            const emailCheck = await client.query('SELECT id FROM students WHERE LOWER(email) = $1 AND institute_id = $2', [email, instId]);
            if (emailCheck.rows[0]) {
                errors.push({ row: rowNo, error: `Email ${email} already exists` });
                continue;
            }

            const studentId = `s_${randomUUID().replace(/-/g, '').substring(0, 8)}`;
            // Savepoint per row: one bad row (e.g. a date like 15/08/2008) must not abort the rest
            await client.query('SAVEPOINT import_row');
            try {
                // Optional login (generated password) for the student and parent
                let userId = null, password = null, parentLogin = null, loginNote = null;
                if (create_logins) {
                    const taken = await client.query('SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) AND institute_id = $2', [email, instId]);
                    if (taken.rows[0]) {
                        loginNote = 'Email already has a login; student added without a new login';
                    } else {
                        password = defaultStudentPassword({ name, date_of_birth, parent_name });
                        userId = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
                        await client.query(
                            'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
                            [userId, instId, name, email.trim().toLowerCase(), bcrypt.hashSync(password, 10), 'student', phone || null]
                        );
                        parentLogin = await ensureParentLogin(client, { instId, studentEmail: email, studentName: name, parent_name, parent_email, parent_phone });
                    }
                }
                await client.query(
                    `INSERT INTO students (id, institute_id, academic_year_id, class_id, name, email, roll_number,
                                            admission_date, date_of_birth, gender, address, phone, blood_group, ai_plan_enabled,
                                            parent_name, parent_email, parent_phone, user_id, parent_id)
                                            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
                    [studentId, instId, classYear.get(class_id) || ayId, class_id || null, name, email, roll_number,
                                                admission_date || null, date_of_birth || null, gender || null, address || null, phone || null, blood_group || null, ai_plan_enabled === true,
                                                parent_name || null, parent_email || null, parent_phone || null, userId, parentLogin?.userId || null]
                );
                await client.query('RELEASE SAVEPOINT import_row');
                successCount++;
                if (create_logins) {
                    credentials.push({
                        row: rowNo, name, roll_number, login_id: userId ? email.trim().toLowerCase() : null, password, note: loginNote,
                        phone: phone || null, parent_phone: parent_phone || null,
                        parent_login_id: parentLogin?.login_id || null,
                        parent_password: parentLogin ? (parentLogin.existing ? '(existing login, unchanged)' : parentLogin.password) : null,
                    });
                }
            } catch (err) {
                await client.query('ROLLBACK TO SAVEPOINT import_row');
                const reason = err.code === '22007' || err.code === '22008' ? 'Invalid date (use DD-MM-YYYY, e.g. 15-08-2010)'
                    : err.code === '23503' ? 'Class not found' : 'Failed to import student';
                errors.push({ row: rowNo, error: reason });
            }
        }

        if (successCount === 0 && errors.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: 'All imports failed', errors, error: { message: 'No students were imported. See the row errors.', errors } });
        }

        await client.query('COMMIT');

        await logAudit({ instituteId: instId, userId: req.user.id, action: 'bulk_create', entityType: 'student', newValues: { successCount, errorCount: errors.length }, req });

        const message = `Imported ${successCount} student${successCount === 1 ? '' : 's'}.`;
        res.status(201).json({ success: true, message, errors, data: { message, errors, credentials } });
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
        parent_name, parent_email, parent_phone, blood_group, ai_plan_enabled, create_login } = req.body;
    // Blank password = the default rule (first name + DOB); students change it at first login
    const password = (req.body.password || '').trim() || defaultStudentPassword({ name, date_of_birth, parent_name });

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
        // The student joins their class's academic year (or the current year when no class is set)
        const ayResult = class_id
            ? await client.query('SELECT academic_year_id AS id FROM classes WHERE id = $1 AND institute_id = $2', [class_id, instId])
            : await client.query('SELECT id FROM academic_years WHERE institute_id = $1 AND is_current = true', [instId]);
        if (!ayResult.rows[0]) throw new AppError(class_id ? 'Class not found' : 'No current academic year found', 404);
        const ayId = ayResult.rows[0].id;

        let userId = null;

        // Optionally create a user login for the student
        if (create_login) {
            if (password.length < 8) {
                throw new AppError('Password must be at least 8 characters (or leave it blank for the default)', 400);
            }
            userId = `u_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
            const passwordHash = bcrypt.hashSync(password, 12);
            await client.query(
                'INSERT INTO users (id, institute_id, name, email, password_hash, role, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, true)',
                [userId, instId, name, email.trim().toLowerCase(), passwordHash, 'student']
            );
        }

        // Parent login (its own generated password) when parent email is given
        const parentLogin = create_login
            ? await ensureParentLogin(client, { instId, studentEmail: email, studentName: name, parent_name, parent_email, parent_phone })
            : null;
        const parentUserId = parentLogin?.userId || null;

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
        const credentials = create_login ? {
            name, login_id: email.trim().toLowerCase(), password,
            phone: phone || null, parent_phone: parent_phone || null,
            parent_login: parentLogin ? { login_id: parentLogin.login_id, password: parentLogin.password, existing: parentLogin.existing } : null,
        } : null;
        res.status(201).json({ success: true, data: { student: result.rows[0], credentials } });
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

/**
 * Create the parent's login or give it a new password; links it to the student.
 * A parent who already has a login through a brother/sister is only linked: their
 * password is NOT reset (returns password: null, existing: true).
 */
async function setParentPassword(s, requested) {
    const password = requested || generatePassword(s.parent_name || 'Parent');
    if (password.length < 8) throw new AppError('Password must be at least 8 characters', 400);
    const hash = bcrypt.hashSync(password, 12);

    let parent = null;
    if (s.parent_id) {
        parent = (await query('SELECT id, email, name, phone FROM users WHERE id = $1', [s.parent_id])).rows[0] || null;
    }
    if (!parent) {
        if (!s.parent_email) throw new AppError("Add the parent's email first (Edit Details → Parent). It is their login ID.", 400);
        if (s.parent_email.trim().toLowerCase() === String(s.email).trim().toLowerCase()) {
            throw new AppError("The parent email is the same as the student's email. Use a different parent email.", 400);
        }
        const existing = (await query('SELECT id, role, email, name, phone FROM users WHERE LOWER(email) = LOWER($1) AND institute_id = $2', [s.parent_email.trim(), s.institute_id])).rows[0];
        if (existing && existing.role !== 'parent') throw new AppError('This parent email is already used by another (non-parent) account.', 409);
        if (existing) {
            await query('UPDATE students SET parent_id = $1, updated_at = NOW() WHERE id = $2', [existing.id, s.id]);
            return {
                role: 'parent', name: existing.name || s.parent_name || `Parent of ${s.name}`, login_id: existing.email, password: null,
                existing: true, phone: s.parent_phone || existing.phone || null, parent_phone: null, parent_login: null,
            };
        } else {
            const id = `u_${uuid().replace(/-/g, '').substring(0, 10)}`;
            await query(
                'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
                [id, s.institute_id, s.parent_name || `Parent of ${s.name}`, s.parent_email.trim().toLowerCase(), hash, 'parent', s.parent_phone || null]
            );
            parent = { id, email: s.parent_email.trim().toLowerCase(), name: s.parent_name, phone: s.parent_phone };
        }
        await query('UPDATE students SET parent_id = $1, updated_at = NOW() WHERE id = $2', [parent.id, s.id]);
    }
    await query('UPDATE users SET password_hash = $1, must_change_password = true, is_active = true, updated_at = NOW() WHERE id = $2', [hash, parent.id]);
    return {
        role: 'parent', name: parent.name || s.parent_name || `Parent of ${s.name}`, login_id: parent.email, password,
        phone: s.parent_phone || parent.phone || null, parent_phone: null, parent_login: null,
    };
}

// POST /api/students/:id/login — create the student's login, or set a new password.
// Body { target: 'parent' } does the same for the student's parent.
// Returns the login ID and the new password so the admin can share it.
router.post('/:id/login', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT * FROM students WHERE id = $1', [req.params.id]);
    const s = rows[0];
    if (!s) throw new AppError('Student not found', 404);
    if (req.user.role !== 'super_admin' && s.institute_id !== req.instituteId) throw new AppError('Access denied', 403);

    // Parent: create their login or set a new password
    if (req.body?.target === 'parent') {
        const result = await setParentPassword(s, (req.body?.password || '').trim());
        await logAudit({ instituteId: s.institute_id, userId: req.user.id, action: 'reset_parent_password', entityType: 'student', entityId: s.id, req });
        return res.json({ success: true, data: { credentials: result } });
    }

    if (!s.email) throw new AppError("Add the student's email first (it is their login ID)", 400);

    const password = (req.body?.password || '').trim() || defaultStudentPassword(s);
    if (password.length < 8) throw new AppError('Password must be at least 8 characters', 400);
    const hash = bcrypt.hashSync(password, 12);

    const client = await getClient();
    let loginId, created = false, parentLogin = null;
    try {
        await client.query('BEGIN');
        if (s.user_id) {
            const u = await client.query(
                'UPDATE users SET password_hash = $1, must_change_password = true, is_active = $2, updated_at = NOW() WHERE id = $3 RETURNING email',
                [hash, s.status === 'active', s.user_id]
            );
            loginId = u.rows[0]?.email;
        }
        if (!loginId) {
            // No login yet: create one (or adopt an unlinked student login with this email)
            const existing = await client.query(
                'SELECT u.id, u.role, u.email, EXISTS (SELECT 1 FROM students x WHERE x.user_id = u.id) AS linked FROM users u WHERE LOWER(u.email) = LOWER($1) AND u.institute_id = $2',
                [s.email, s.institute_id]
            );
            let userId;
            if (existing.rows[0]) {
                if (existing.rows[0].role !== 'student' || existing.rows[0].linked) {
                    throw new AppError("Another account already uses this student's email. Change the student's email first.", 409);
                }
                userId = existing.rows[0].id;
                await client.query('UPDATE users SET password_hash = $1, must_change_password = true, is_active = true, updated_at = NOW() WHERE id = $2', [hash, userId]);
                loginId = existing.rows[0].email;
            } else {
                userId = `u_${uuid().replace(/-/g, '').substring(0, 10)}`;
                loginId = s.email.trim().toLowerCase();
                await client.query(
                    'INSERT INTO users (id, institute_id, name, email, password_hash, role, phone, must_change_password) VALUES ($1, $2, $3, $4, $5, $6, $7, true)',
                    [userId, s.institute_id, s.name, loginId, hash, 'student', s.phone || null]
                );
            }
            await client.query('UPDATE students SET user_id = $1, updated_at = NOW() WHERE id = $2', [userId, s.id]);
            created = true;
        }

        // Parent: create a login if they don't have one yet; never reset an existing parent's password here
        if (!s.parent_id) {
            parentLogin = await ensureParentLogin(client, {
                instId: s.institute_id, studentEmail: s.email, studentName: s.name,
                parent_name: s.parent_name, parent_email: s.parent_email, parent_phone: s.parent_phone,
            });
            if (parentLogin) await client.query('UPDATE students SET parent_id = $1 WHERE id = $2', [parentLogin.userId, s.id]);
        } else {
            const p = await client.query('SELECT email FROM users WHERE id = $1', [s.parent_id]);
            if (p.rows[0]) parentLogin = { login_id: p.rows[0].email, password: null, existing: true };
        }
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }

    await logAudit({ instituteId: s.institute_id, userId: req.user.id, action: created ? 'create_login' : 'reset_password', entityType: 'student', entityId: s.id, req });
    res.json({
        success: true,
        data: {
            credentials: {
                name: s.name, login_id: loginId, password, created,
                phone: s.phone || null, parent_phone: s.parent_phone || null,
                parent_login: parentLogin ? { login_id: parentLogin.login_id, password: parentLogin.password, existing: parentLogin.existing } : null,
            },
        },
    });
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

    // Required fields: blank = unchanged. Optional fields: left out = unchanged; sent empty = cleared (NULL)
    const keep = (v, old) => (v === undefined || v === null || String(v).trim() === '' ? old : String(v).trim());
    const opt = (v, old) => (v === undefined ? old : (v === null || String(v).trim() === '' ? null : String(v).trim()));

    // A new class must belong to this institute (and to the teacher, for faculty);
    // the student moves to that class's academic year with it.
    let newClassId = e.class_id, academicYearId = e.academic_year_id;
    if (class_id !== undefined && (class_id || null) !== e.class_id) {
        newClassId = class_id || null;
        if (newClassId) {
            const cls = await query('SELECT academic_year_id FROM classes WHERE id = $1 AND institute_id = $2', [newClassId, e.institute_id]);
            if (!cls.rows[0]) throw new AppError('Class not found', 404);
            if (req.user.role === 'faculty' && !(await checkFacultyPermission(req, newClassId, 'manage_students'))) {
                throw new AppError('You do not have permission to move students into that class.', 403);
            }
            academicYearId = cls.rows[0].academic_year_id;
        }
    }

    try {
        await query(
            `UPDATE students SET name = $1, email = $2, roll_number = $3, class_id = $4,
             admission_date = $5, date_of_birth = $6, gender = $7, address = $8, phone = $9,
             parent_name = $10, parent_email = $11, parent_phone = $12, blood_group = $13,
             status = $14, ai_plan_enabled = $15, academic_year_id = $16, updated_at = NOW() WHERE id = $17`,
            [
                keep(name, e.name), keep(email, e.email), keep(roll_number, e.roll_number), newClassId,
                opt(admission_date, e.admission_date), opt(date_of_birth, e.date_of_birth), opt(gender, e.gender),
                opt(address, e.address), opt(phone, e.phone), opt(parent_name, e.parent_name),
                opt(parent_email, e.parent_email), opt(parent_phone, e.parent_phone),
                opt(blood_group, e.blood_group), status || e.status,
                ai_plan_enabled === undefined ? e.ai_plan_enabled : ai_plan_enabled,
                academicYearId,
                req.params.id,
            ]
        );
    } catch (err) {
        if (err.code === '23505') throw new AppError('This roll number is already used in that class (possibly by a deleted student). Use a different roll number.', 409);
        throw err;
    }

    // Keep the student's login in step (name, email, active/inactive)
    if (e.user_id) {
        try {
            await query(
                'UPDATE users SET name = $1, email = $2, is_active = $3, updated_at = NOW() WHERE id = $4',
                [keep(name, e.name), keep(email, e.email).trim().toLowerCase(), (status || e.status) === 'active', e.user_id]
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
