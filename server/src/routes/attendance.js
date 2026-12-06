import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, checkFacultyPermission } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// ── helper: resolve teacher id if role is teacher ──
async function resolveTeacherId(user) {
  if (user.role === 'faculty') {
    const r = await query('SELECT id FROM teachers WHERE user_id = $1 AND institute_id = $2', [user.id, user.institute_id]);
    return r.rows[0]?.id || null;
  }
  return null;
}

// "Today" in India, whatever timezone the database session uses
const IST_TODAY = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;

// Every class a teacher teaches in any way: subject assignments, timetable periods,
// class_subjects, or as class teacher. `p` is the SQL placeholder holding the teacher id.
const teacherClassesSql = (p) => `SELECT class_id FROM teacher_assignments WHERE teacher_id = ${p}
  UNION SELECT class_id FROM timetable WHERE teacher_id = ${p}
  UNION SELECT class_id FROM class_subjects WHERE teacher_id = ${p}
  UNION SELECT id FROM classes WHERE class_teacher_id = ${p}`;

// GET /api/attendance — list with filters (paginated)
router.get('/', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id, subject_id, date, student_id, from_date, to_date, page = '1', limit = '100' } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const emptyPage = () => res.json({
    success: true,
    data: { records: [], pagination: { page: parseInt(page), limit: parseInt(limit), total: 0, totalPages: 0 } },
  });

  let sql = `SELECT ar.*, s.name AS student_name, s.roll_number,
             c.name AS class_name, c.section,
             sub.name AS subject_name, u.name AS marked_by_name
             FROM attendance_records ar
             JOIN students s ON ar.student_id = s.id
             JOIN classes c ON ar.class_id = c.id
             LEFT JOIN subjects sub ON ar.subject_id = sub.id
             LEFT JOIN users u ON ar.marked_by = u.id
             WHERE ar.institute_id = $1`;
  const params = [instId];

  if (class_id) { params.push(class_id); sql += ` AND ar.class_id = $${params.length}`; }
  // subject_id=general → the period-less "General" register only (not whichever subject comes last)
  if (subject_id === 'general') { sql += ' AND ar.subject_id IS NULL'; }
  else if (subject_id) { params.push(subject_id); sql += ` AND ar.subject_id = $${params.length}`; }
  if (date) { params.push(date); sql += ` AND ar.date = $${params.length}`; }
  if (student_id) { params.push(student_id); sql += ` AND ar.student_id = $${params.length}`; }
  if (from_date) { params.push(from_date); sql += ` AND ar.date >= $${params.length}`; }
  if (to_date) { params.push(to_date); sql += ` AND ar.date <= $${params.length}`; }

  // scope for teachers — only classes they teach (assignments, timetable, class teacher); no profile → nothing
  if (req.user.role === 'faculty') {
    const teacherId = await resolveTeacherId(req.user);
    if (!teacherId) return emptyPage();
    params.push(teacherId);
    sql += ` AND ar.class_id IN (${teacherClassesSql(`$${params.length}`)})`;
  }

  // scope for student role (fail closed: no student profile → no records)
  if (req.user.role === 'student') {
    const sr = await query('SELECT id FROM students WHERE user_id = $1 AND institute_id = $2', [req.user.id, instId]);
    if (!sr.rows[0]) return emptyPage();
    params.push(sr.rows[0].id); sql += ` AND ar.student_id = $${params.length}`;
  }

  // scope for parent role — children only
  if (req.user.role === 'parent') {
    params.push(req.user.id);
    sql += ` AND ar.student_id IN (SELECT id FROM students WHERE parent_id = $${params.length})`;
  }

  const countSql = `SELECT COUNT(*) AS count FROM (${sql}) AS _c`;
  sql += ` ORDER BY ar.date DESC, s.roll_number`;
  sql += ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  params.push(parseInt(limit), offset);

  const [dataRes, countRes] = await Promise.all([
    query(sql, params),
    query(countSql, params.slice(0, -2)),
  ]);

  const total = countRes.rows[0]?.count ?? 0;

  res.json({
    success: true,
    data: {
      records: dataRes.rows,
      pagination: {
        page: parseInt(page), limit: parseInt(limit),
        total: parseInt(total),
        totalPages: Math.ceil(parseInt(total) / parseInt(limit)),
      },
    },
  });
}));

// GET /api/attendance/summary — per-student summary
router.get('/summary', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id, student_id, from_date, to_date } = req.query;

  let conditions = 's.institute_id = $1 AND s.status = \'active\'';
  const params = [instId];

  if (class_id) { params.push(class_id); conditions += ` AND s.class_id = $${params.length}`; }
  if (student_id) { params.push(student_id); conditions += ` AND s.id = $${params.length}`; }
  // Students see only themselves, parents only their children
  if (req.user.role === 'student') { params.push(req.user.id); conditions += ` AND s.user_id = $${params.length}`; }
  if (req.user.role === 'parent') { params.push(req.user.id); conditions += ` AND s.parent_id = $${params.length}`; }
  // Teachers see only students in the classes they teach
  if (req.user.role === 'faculty') {
    const teacherId = await resolveTeacherId(req.user);
    if (!teacherId) return res.json({ success: true, data: { summary: [] } });
    params.push(teacherId); conditions += ` AND s.class_id IN (${teacherClassesSql(`$${params.length}`)})`;
  }

  let dateCondition = '';
  if (from_date) { params.push(from_date); dateCondition += ` AND ar.date >= $${params.length}`; }
  if (to_date) { params.push(to_date); dateCondition += ` AND ar.date <= $${params.length}`; }

  // Counts are per class period (one record per student/date/subject), not per school day.
  // One rule everywhere: late counts as attended → percentage = (present + late) / total.
  const { rows } = await query(
    `SELECT s.id AS student_id, s.name AS student_name, s.roll_number,
       COUNT(ar.id) AS total_days,
       COUNT(*) FILTER (WHERE ar.status = 'present') AS present_days,
       COUNT(*) FILTER (WHERE ar.status = 'absent') AS absent_days,
       COUNT(*) FILTER (WHERE ar.status = 'late') AS late_days,
       COUNT(*) FILTER (WHERE ar.status = 'excused') AS excused_days,
       COUNT(*) FILTER (WHERE ar.status IN ('present', 'late')) AS attended_days,
       ROUND(COUNT(*) FILTER (WHERE ar.status IN ('present', 'late'))::NUMERIC / NULLIF(COUNT(ar.id), 0) * 100, 1) AS attendance_percentage
     FROM students s
     LEFT JOIN attendance_records ar ON s.id = ar.student_id ${dateCondition}
     WHERE ${conditions}
     GROUP BY s.id, s.name, s.roll_number
     ORDER BY s.roll_number`,
    params
  );

  res.json({ success: true, data: { summary: rows } });
}));

// GET /api/attendance/subject-wise — per-subject breakdown
router.get('/subject-wise', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  let { student_id } = req.query;

  // Students always get their own record
  if (req.user.role === 'student') {
    const sr = await query('SELECT id FROM students WHERE user_id = $1 AND institute_id = $2', [req.user.id, instId]);
    student_id = sr.rows[0]?.id;
  }

  if (!student_id) throw new AppError('student_id query param required', 400);
  if (req.user.role === 'parent') {
    const own = await query('SELECT 1 FROM students WHERE id = $1 AND parent_id = $2', [student_id, req.user.id]);
    if (!own.rows[0]) throw new AppError('Access denied', 403);
  }

  const { rows } = await query(
    `SELECT sub.name AS subject_name, sub.id AS subject_id,
       COUNT(*) AS total_classes,
       COUNT(*) FILTER (WHERE ar.status IN ('present', 'late')) AS present,
       COUNT(*) FILTER (WHERE ar.status = 'late') AS late,
       COUNT(*) FILTER (WHERE ar.status = 'absent') AS absent,
       ROUND(COUNT(*) FILTER (WHERE ar.status IN ('present', 'late'))::NUMERIC / NULLIF(COUNT(*), 0) * 100, 1) AS percentage
     FROM attendance_records ar
     JOIN subjects sub ON ar.subject_id = sub.id
     WHERE ar.student_id = $1 AND ar.institute_id = $2
     GROUP BY sub.id, sub.name ORDER BY sub.name`,
    [student_id, instId]
  );
  res.json({ success: true, data: { subjectWise: rows } });
}));

// GET /api/attendance/monthly — calendar view data
router.get('/monthly', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  let { class_id, student_id, year, month, group } = req.query;
  const params = [instId];
  let where = 'ar.institute_id = $1';
  const empty = () => res.json({ success: true, data: group === 'day' ? { days: [] } : { records: [] } });

  if (class_id) { params.push(class_id); where += ` AND ar.class_id = $${params.length}`; }

  // Auto-scope for student role (fail closed: no student profile → no records)
  if (req.user.role === 'student') {
    const sr = await query('SELECT id FROM students WHERE user_id = $1 AND institute_id = $2', [req.user.id, instId]);
    if (!sr.rows[0]) return empty();
    student_id = sr.rows[0].id;
  }

  // Auto-scope for parent role — children only
  if (req.user.role === 'parent') {
    params.push(req.user.id);
    where += ` AND ar.student_id IN (SELECT id FROM students WHERE parent_id = $${params.length})`;
  }

  // Teachers — only classes they teach
  if (req.user.role === 'faculty') {
    const teacherId = await resolveTeacherId(req.user);
    if (!teacherId) return empty();
    params.push(teacherId);
    where += ` AND ar.class_id IN (${teacherClassesSql(`$${params.length}`)})`;
  }

  if (student_id) { params.push(student_id); where += ` AND ar.student_id = $${params.length}`; }
  if (year && month) {
    const y = Number(year), m = Number(month);
    const firstDay = `${y}-${String(m).padStart(2, '0')}-01`;
    // First day of NEXT month — avoids Feb-28/29 and 30-day month issues entirely
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    params.push(firstDay, nextMonth);
    where += ` AND ar.date >= $${params.length - 1} AND ar.date < $${params.length}`;
  }

  // group=day → per-date, per-class totals (enough for calendar dots, far smaller than every record)
  if (group === 'day') {
    const { rows } = await query(
      `SELECT ar.date, ar.class_id, COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE ar.status = 'absent')::int AS absent
       FROM attendance_records ar
       WHERE ${where}
       GROUP BY ar.date, ar.class_id
       ORDER BY ar.date`,
      params
    );
    return res.json({ success: true, data: { days: rows } });
  }

  const { rows } = await query(
    `SELECT ar.date, ar.status, ar.student_id, ar.class_id, s.name AS student_name, sub.name AS subject_name
     FROM attendance_records ar
     JOIN students s ON ar.student_id = s.id
     LEFT JOIN subjects sub ON ar.subject_id = sub.id
     WHERE ${where}
     ORDER BY ar.date`,
    params
  );
  res.json({ success: true, data: { records: rows } });
}));

// POST /api/attendance — bulk mark attendance
router.post('/', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { records, class_id, date, subject_id } = req.body;

  if (!Array.isArray(records) || !records.length || !class_id || !date) {
    throw new AppError('records[], class_id, and date are required', 400);
  }
  const parsedDate = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    throw new AppError('date must be a valid YYYY-MM-DD date', 400);
  }
  const VALID_STATUSES = ['present', 'absent', 'late', 'excused'];
  if (records.some(r => !r || !r.student_id || !VALID_STATUSES.includes(r.status))) {
    throw new AppError('Each record needs a student_id and a status of present, absent, late or excused', 400);
  }

  // No marking for future dates (India time) or holidays
  const dayCheck = await query(
    `SELECT $1::date > ${IST_TODAY} AS is_future,
       (SELECT name FROM holidays WHERE institute_id = $2 AND date = $1::date LIMIT 1) AS holiday_name`,
    [date, instId]
  );
  if (dayCheck.rows[0]?.is_future) throw new AppError("Attendance can't be marked for a future date", 400);
  if (dayCheck.rows[0]?.holiday_name) {
    throw new AppError(`${date} is a holiday (${dayCheck.rows[0].holiday_name}), so attendance can't be marked`, 400);
  }

  // Enforce permissions for faculty
  if (req.user.role === 'faculty') {
    // First check if they have the manage_attendance permission for this class (permission matrix)
    let allowed = await checkFacultyPermission(req, class_id, 'manage_attendance');

    if (!allowed) {
      const teacherId = await resolveTeacherId(req.user);
      if (teacherId) {
        // Otherwise allow the teacher of this subject (teacher_assignments / class_subjects), the timetable
        // teacher for this class (and subject, if given), or the class teacher set on the class record
        // when the class_teacher role keeps manage_attendance (the default).
        const { rows } = await query(
          `SELECT 1 WHERE
             ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3))
             OR ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM class_subjects WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3))
             OR EXISTS (SELECT 1 FROM timetable WHERE teacher_id = $1 AND class_id = $2 AND ($3::text IS NULL OR subject_id = $3))
             OR (EXISTS (SELECT 1 FROM classes WHERE id = $2 AND class_teacher_id = $1)
                 AND COALESCE((SELECT COALESCE((permissions->>'manage_attendance')::boolean, false)
                                FROM institute_role_permissions WHERE institute_id = $4 AND role = 'class_teacher'), true))`,
          [teacherId, class_id, subject_id || null, instId]
        );
        allowed = rows.length > 0;
      }
    }

    if (!allowed) {
      throw new AppError(subject_id
        ? 'You can only mark attendance for subjects you teach in this class'
        : 'Only the class teacher, or a teacher with periods for this class in the timetable, can mark general attendance for this class', 403);
    }
  }

  // Every student must belong to this class (stops a stale roster being saved into another period's class)
  const studentIds = [...new Set(records.map(r => r.student_id))];
  const inClass = await query(
    'SELECT id FROM students WHERE id = ANY($1::text[]) AND class_id = $2 AND institute_id = $3',
    [studentIds, class_id, instId]
  );
  if (inClass.rows.length !== studentIds.length) {
    const missing = studentIds.length - inClass.rows.length;
    throw new AppError(`${missing} student${missing === 1 ? ' is' : 's are'} not in this class. Reload the class and try again.`, 400);
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    for (const rec of records) {
      const id = `att_${randomUUID().replace(/-/g, '').substring(0, 12)}`;
      await client.query(
        `INSERT INTO attendance_records (id, institute_id, student_id, class_id, subject_id, date, status, marked_by, remarks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (student_id, date, COALESCE(subject_id, 'general'))
         DO UPDATE SET status=$7, marked_by=$8, remarks=$9, updated_at=NOW()`,
        [id, instId, rec.student_id, class_id, subject_id || null, date, rec.status, req.user.id, rec.remarks || null]
      );
    }
    await client.query('COMMIT');
    await logAudit({ instituteId: instId, userId: req.user.id, action: 'mark_attendance', entityType: 'attendance', newValues: { class_id, date, count: records.length }, req });
    res.json({ success: true, message: `Attendance marked for ${records.length} students` });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}));

export default router;
