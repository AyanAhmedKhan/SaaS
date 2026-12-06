import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, checkFacultyPermission } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// GET /api/assignments — list assignments
router.get('/', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id, subject_id, status, search } = req.query;
  const pageNum = Math.max(parseInt(req.query.page) || 1, 1);
  const limitNum = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
  const offset = (pageNum - 1) * limitNum;
  const params = [instId];

  // Students/parents: whether (their) child has handed it in, and the marks
  let mineSql = '';
  if (req.user.role === 'student' || req.user.role === 'parent') {
    params.push(req.user.id);
    const who = req.user.role === 'student' ? 'st.user_id' : 'st.parent_id';
    mineSql = `,
             (SELECT MAX(asb.submitted_at) FROM assignment_submissions asb JOIN students st ON st.id = asb.student_id
               WHERE asb.assignment_id = a.id AND ${who} = $${params.length}) AS my_submitted_at,
             (SELECT MAX(asb.marks_obtained) FROM assignment_submissions asb JOIN students st ON st.id = asb.student_id
               WHERE asb.assignment_id = a.id AND ${who} = $${params.length}) AS my_marks`;
  }

  let sql = `SELECT a.*, c.name AS class_name, c.section, sub.name AS subject_name,
             t.name AS created_by_name${mineSql},
             (SELECT COUNT(*)::int FROM assignment_submissions asb WHERE asb.assignment_id = a.id) AS submission_count,
             (SELECT COUNT(*)::int FROM assignment_submissions asb WHERE asb.assignment_id = a.id AND asb.marks_obtained IS NULL) AS ungraded_count,
             (SELECT COUNT(*)::int FROM students s WHERE s.class_id = a.class_id AND s.status='active') AS total_students
             FROM assignments a
             JOIN classes c ON a.class_id = c.id
             LEFT JOIN subjects sub ON a.subject_id = sub.id
             LEFT JOIN teachers t ON a.teacher_id = t.id
             WHERE a.institute_id = $1`;

  if (class_id) { params.push(class_id); sql += ` AND a.class_id = $${params.length}`; }
  if (subject_id) { params.push(subject_id); sql += ` AND a.subject_id = $${params.length}`; }
  if (search) { params.push(`%${search}%`); sql += ` AND (a.title ILIKE $${params.length} OR sub.name ILIKE $${params.length})`; }

  // scope for teachers
  if (req.user.role === 'faculty') {
    const tr = await query('SELECT id FROM teachers WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    params.push(tr.rows[0]?.id || null); // no teacher profile: nothing matches
    sql += ` AND (a.teacher_id=$${params.length} OR a.class_id IN (SELECT id FROM classes WHERE class_teacher_id=$${params.length}))`;
  }

  // scope for students
  if (req.user.role === 'student') {
    const sr = await query('SELECT class_id FROM students WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    params.push(sr.rows[0]?.class_id || null);
    sql += ` AND a.class_id = $${params.length} AND a.status <> 'draft'`;
  }

  // scope for parents: their children's classes only
  if (req.user.role === 'parent') {
    params.push(req.user.id);
    sql += ` AND a.class_id IN (SELECT class_id FROM students WHERE parent_id = $${params.length}) AND a.status <> 'draft'`;
  }

  // ?summary=1: header stats over the same filters, across every status (not just this page)
  const summarySql = req.query.summary === '1'
    ? `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE _s.status = 'published')::int AS published,
              COUNT(*) FILTER (WHERE _s.status = 'draft')::int AS draft,
              COUNT(*) FILTER (WHERE _s.status = 'closed')::int AS closed,
              COALESCE(SUM(_s.ungraded_count), 0)::int AS ungraded
       FROM (${sql}) AS _s`
    : null;
  const summaryParams = [...params];

  if (status) { params.push(status); sql += ` AND a.status = $${params.length}`; }

  const countSql = `SELECT COUNT(*)::int AS count FROM (${sql}) AS _c`;
  // a.id breaks due-date ties so "Load more" pages never repeat or skip rows
  sql += ` ORDER BY a.due_date DESC, a.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  params.push(limitNum, offset);

  const [dataRes, countRes, summaryRes] = await Promise.all([
    query(sql, params),
    query(countSql, params.slice(0, -2)),
    summarySql ? query(summarySql, summaryParams) : null,
  ]);
  const total = Number(countRes.rows[0]?.count ?? 0);

  res.json({
    success: true,
    data: {
      assignments: dataRes.rows,
      pagination: {
        page: pageNum, limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
      ...(summaryRes ? { summary: summaryRes.rows[0] } : {}),
    },
  });
}));

// GET /api/assignments/:id — with submissions
router.get('/:id', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;

  const asgn = await query(
    `SELECT a.*, c.name AS class_name, c.section, sub.name AS subject_name, t.name AS created_by_name,
            (SELECT COUNT(*)::int FROM students s WHERE s.class_id = a.class_id AND s.status = 'active') AS total_students
     FROM assignments a
     JOIN classes c ON a.class_id = c.id
     LEFT JOIN subjects sub ON a.subject_id = sub.id
     LEFT JOIN teachers t ON a.teacher_id = t.id
     WHERE a.id = $1 AND a.institute_id = $2`,
    [req.params.id, instId]
  );
  if (!asgn.rows[0]) throw new AppError('Assignment not found', 404);

  if (req.user.role === 'student' || req.user.role === 'parent') {
    const own = await query(
      req.user.role === 'student'
        ? 'SELECT id FROM students WHERE user_id=$1 AND class_id=$2'
        : 'SELECT id FROM students WHERE parent_id=$1 AND class_id=$2',
      [req.user.id, asgn.rows[0].class_id]
    );
    if (!own.rows[0] || asgn.rows[0].status === 'draft') throw new AppError('Assignment not found', 404);
  }

  // Teachers: only assignments they created, or for a class they teach / are class teacher of
  if (req.user.role === 'faculty') {
    const tr = await query('SELECT id FROM teachers WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    const teacherId = tr.rows[0]?.id;
    const a = asgn.rows[0];
    let allowed = !!teacherId && a.teacher_id === teacherId;
    if (!allowed && teacherId) {
      const teaches = await query(
        `SELECT 1 FROM classes WHERE id=$1 AND class_teacher_id=$2
         UNION ALL SELECT 1 FROM teacher_assignments WHERE class_id=$1 AND teacher_id=$2
         UNION ALL SELECT 1 FROM class_subjects WHERE class_id=$1 AND teacher_id=$2
         LIMIT 1`,
        [a.class_id, teacherId]
      );
      allowed = teaches.rowCount > 0;
    }
    if (!allowed) throw new AppError('Assignment not found', 404);
  }

  let subsQuery = `SELECT asb.*, s.name AS student_name, s.roll_number
     FROM assignment_submissions asb
     JOIN students s ON asb.student_id = s.id
     WHERE asb.assignment_id = $1 AND s.institute_id = $2`;
  const subsParams = [req.params.id, instId];

  if (req.user.role === 'student') {
    const sr = await query('SELECT id FROM students WHERE user_id=$1', [req.user.id]);
    if (sr.rows[0]) {
      subsParams.push(sr.rows[0].id);
      subsQuery += ` AND asb.student_id = $${subsParams.length}`;
    }
  }
  if (req.user.role === 'parent') {
    subsParams.push(req.user.id);
    subsQuery += ` AND s.parent_id = $${subsParams.length}`;
  }

  subsQuery += ` ORDER BY asb.submitted_at DESC`;
  const subs = await query(subsQuery, subsParams);

  res.json({ success: true, data: { assignment: asgn.rows[0], submissions: subs.rows } });
}));

// POST /api/assignments — create
router.post('/', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { title, description, instructions, class_id, subject_id, due_date, total_marks, attachment_url, status, allow_late_submission } = req.body;
  if (!title || !class_id || !due_date) throw new AppError('title, class_id, due_date required', 400);
  if (!subject_id || subject_id === 'none') throw new AppError('Please choose a subject', 400);

  const clsRec = await query('SELECT academic_year_id, class_teacher_id FROM classes WHERE id=$1 AND institute_id=$2', [class_id, instId]);
  if (!clsRec.rows[0]) throw new AppError('Class not found', 404);
  const subRec = await query('SELECT 1 FROM subjects WHERE id=$1 AND institute_id=$2', [subject_id, instId]);
  if (!subRec.rows[0]) throw new AppError('Subject not found', 404);
  const academic_year_id = clsRec.rows[0].academic_year_id;

  let teacherId = null;
  if (req.user.role === 'faculty') {
    const tRec = await query('SELECT id FROM teachers WHERE user_id=$1', [req.user.id]);
    teacherId = tRec.rows[0]?.id;

    // Check global permission
    const hasGlobalPermission = await checkFacultyPermission(req, class_id, 'manage_assignments');

    // If no global permission, but a subject_id is provided, check if they teach this specific subject for this class
    if (!hasGlobalPermission && subject_id && teacherId) {
      const subCheck = await query(
        'SELECT 1 FROM teacher_assignments WHERE teacher_id=$1 AND class_id=$2 AND subject_id=$3',
        [teacherId, class_id, subject_id]
      );
      if (subCheck.rowCount === 0) {
        throw new AppError('You do not have permission to create an assignment for this class/subject', 403);
      }
    } else if (!hasGlobalPermission && (!subject_id || !teacherId)) {
      throw new AppError('You do not have permission to create assignments for this class', 403);
    }
  }

  // Admin-created: credit the teacher of this class + subject, else the class teacher
  if (!teacherId) {
    const subTeacher = await query(
      `SELECT teacher_id FROM teacher_assignments WHERE class_id=$1 AND subject_id=$2
       UNION ALL SELECT teacher_id FROM class_subjects WHERE class_id=$1 AND subject_id=$2 AND teacher_id IS NOT NULL LIMIT 1`,
      [class_id, subject_id]
    );
    teacherId = subTeacher.rows[0]?.teacher_id || clsRec.rows[0].class_teacher_id;
  }
  if (!teacherId) {
    const fallback = await query(`SELECT id FROM teachers WHERE institute_id=$1 AND status='active' ORDER BY created_at LIMIT 1`, [instId]);
    teacherId = fallback.rows[0]?.id;
  }
  if (!teacherId) throw new AppError('Add at least one teacher before creating assignments', 400);

  const id = `asgn_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
  await query(
    `INSERT INTO assignments (id, institute_id, class_id, subject_id, teacher_id, academic_year_id, title, description, instructions, due_date, total_marks, attachment_url, status, allow_late_submission)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [id, instId, class_id, subject_id, teacherId, academic_year_id, title, description || null, instructions || null, due_date, total_marks || 100, attachment_url || null, status || 'draft', allow_late_submission !== undefined ? allow_late_submission : false]
  );

  const { rows } = await query('SELECT * FROM assignments WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_assignment', entityType: 'assignment', entityId: id, req });
  res.status(201).json({ success: true, data: { assignment: rows[0] } });
}));

// PUT /api/assignments/:id — update
router.put('/:id', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const existing = await query('SELECT * FROM assignments WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Assignment not found', 404);

  let teacherId = null;
  if (req.user.role === 'faculty') {
    const tRec = await query('SELECT id FROM teachers WHERE user_id=$1', [req.user.id]);
    teacherId = tRec.rows[0]?.id || null;
    const clsRec = await query('SELECT class_teacher_id FROM classes WHERE id=$1', [existing.rows[0].class_id]);

    // Check if they are the original creator OR the class teacher
    let allowed = !!teacherId && (existing.rows[0].teacher_id === teacherId || clsRec.rows[0]?.class_teacher_id === teacherId);

    // If neither, check if they are the subject teacher for this assignment's subject
    if (!allowed && existing.rows[0].subject_id && teacherId) {
      const subCheck = await query(
        'SELECT 1 FROM teacher_assignments WHERE teacher_id=$1 AND class_id=$2 AND subject_id=$3',
        [teacherId, existing.rows[0].class_id, existing.rows[0].subject_id]
      );
      if (subCheck.rowCount > 0) allowed = true;
    }

    if (!allowed) {
      throw new AppError('Permission denied to modify this assignment', 403);
    }
  }

  const { title, description, instructions, class_id, subject_id, due_date, total_marks, status, attachment_url, allow_late_submission } = req.body;

  // Moving to another class/subject: it must be this institute's and (for teachers) one they teach
  const newClassId = class_id || existing.rows[0].class_id;
  const newSubjectId = (subject_id && subject_id !== 'none') ? subject_id : existing.rows[0].subject_id;
  let newYearId = null;
  if (newClassId !== existing.rows[0].class_id || newSubjectId !== existing.rows[0].subject_id) {
    const clsRec = await query('SELECT academic_year_id FROM classes WHERE id=$1 AND institute_id=$2', [newClassId, instId]);
    if (!clsRec.rows[0]) throw new AppError('Class not found', 400);
    const subRec = await query('SELECT 1 FROM subjects WHERE id=$1 AND institute_id=$2', [newSubjectId, instId]);
    if (!subRec.rows[0]) throw new AppError('Subject not found', 400);
    if (newClassId !== existing.rows[0].class_id) newYearId = clsRec.rows[0].academic_year_id;

    if (req.user.role === 'faculty') {
      const hasGlobalPermission = await checkFacultyPermission(req, newClassId, 'manage_assignments');
      if (!hasGlobalPermission) {
        const subCheck = await query(
          'SELECT 1 FROM teacher_assignments WHERE teacher_id=$1 AND class_id=$2 AND subject_id=$3',
          [teacherId, newClassId, newSubjectId]
        );
        if (subCheck.rowCount === 0) {
          throw new AppError('You can only move an assignment to a class and subject you teach', 403);
        }
      }
    }
  }

  await query(
    `UPDATE assignments SET title=COALESCE($1,title), description=COALESCE($2,description), instructions=COALESCE($3,instructions),
     class_id=$4, subject_id=$5, academic_year_id=COALESCE($13,academic_year_id),
     due_date=COALESCE($6,due_date), total_marks=COALESCE($7,total_marks), status=COALESCE($8,status),
     attachment_url=COALESCE($9,attachment_url), allow_late_submission=COALESCE($10,allow_late_submission), updated_at=NOW()
     WHERE id=$11 AND institute_id=$12`,
    [title, description, instructions, newClassId, newSubjectId, due_date, total_marks, status, attachment_url, allow_late_submission, req.params.id, instId, newYearId]
  );

  const { rows } = await query('SELECT * FROM assignments WHERE id=$1', [req.params.id]);
  res.json({ success: true, data: { assignment: rows[0] } });
}));

// DELETE /api/assignments/:id
router.delete('/:id', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT * FROM assignments WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Assignment not found', 404);

  if (req.user.role === 'faculty') {
    const tRec = await query('SELECT id FROM teachers WHERE user_id=$1', [req.user.id]);
    const teacherId = tRec.rows[0]?.id;
    const clsRec = await query('SELECT class_teacher_id FROM classes WHERE id=$1', [existing.rows[0].class_id]);

    // Check if they are the original creator OR the class teacher
    let allowed = existing.rows[0].teacher_id === teacherId || clsRec.rows[0]?.class_teacher_id === teacherId;

    // If neither, check if they are the subject teacher for this assignment's subject
    if (!allowed && existing.rows[0].subject_id && teacherId) {
      const subCheck = await query(
        'SELECT 1 FROM teacher_assignments WHERE teacher_id=$1 AND class_id=$2 AND subject_id=$3',
        [teacherId, existing.rows[0].class_id, existing.rows[0].subject_id]
      );
      if (subCheck.rowCount > 0) allowed = true;
    }

    if (!allowed) {
      throw new AppError('Permission denied to delete this assignment', 403);
    }
  }

  await query('DELETE FROM assignments WHERE id=$1', [req.params.id]);
  res.json({ success: true, message: 'Assignment deleted' });
}));

// ── Submissions ──

// POST /api/assignments/:id/submit — student submits
router.post('/:id/submit', authorize('student'), asyncHandler(async (req, res) => {
  const instId = req.instituteId;
  const sr = await query('SELECT id, class_id FROM students WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
  if (!sr.rows[0]) throw new AppError('Student profile not found', 404);

  const asgn = await query('SELECT * FROM assignments WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!asgn.rows[0] || asgn.rows[0].class_id !== sr.rows[0].class_id || asgn.rows[0].status === 'draft') {
    throw new AppError('Assignment not found', 404);
  }
  if (asgn.rows[0].status === 'closed') throw new AppError('This assignment is closed for submissions', 400);

  const { submission_text, file_url } = req.body;
  const id = `sub_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
  // A date-only due date (stored as midnight UTC) means "by the end of that day" in India
  const due = new Date(asgn.rows[0].due_date);
  const deadline = (due.getUTCHours() === 0 && due.getUTCMinutes() === 0)
    ? new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate(), 18, 29, 59))
    : due;
  const isLate = new Date() > deadline;
  if (isLate && !asgn.rows[0].allow_late_submission) {
    throw new AppError('The due date has passed and late submissions are not allowed', 400);
  }

  await query(
    `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_text, file_url, is_late, submitted_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (assignment_id, student_id) DO UPDATE SET submission_text=$4, file_url=$5, is_late=$6, submitted_at=NOW(),
       marks_obtained=NULL, teacher_remarks=NULL, graded_by=NULL, graded_at=NULL, updated_at=NOW()`,
    [id, req.params.id, sr.rows[0].id, submission_text || null, file_url || null, isLate]
  );

  res.json({ success: true, message: 'Assignment submitted' });
}));

// PUT /api/assignments/:assignmentId/submissions/:submissionId/grade — teacher grades
router.put('/:assignmentId/submissions/:submissionId/grade',
  authorize('institute_admin', 'faculty', 'super_admin'),
  asyncHandler(async (req, res) => {
    const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
    const { marks_obtained, teacher_remarks } = req.body;
    if (marks_obtained === undefined || marks_obtained === null || marks_obtained === '') throw new AppError('marks_obtained required', 400);
    const marks = Number(marks_obtained);
    if (!Number.isFinite(marks)) throw new AppError('Marks must be a number', 400);

    // Verify assignment belongs to institute
    const asgn = await query('SELECT id, class_id, subject_id, teacher_id, total_marks FROM assignments WHERE id=$1 AND institute_id=$2', [req.params.assignmentId, instId]);
    if (!asgn.rows[0]) throw new AppError('Assignment not found', 404);
    const totalMarks = Number(asgn.rows[0].total_marks ?? 100);
    if (marks < 0 || marks > totalMarks) throw new AppError(`Marks must be between 0 and ${totalMarks}`, 400);

    if (req.user.role === 'faculty') {
      const tRec = await query('SELECT id FROM teachers WHERE user_id=$1', [req.user.id]);
      const teacherId = tRec.rows[0]?.id;
      const clsRec = await query('SELECT class_teacher_id FROM classes WHERE id=$1', [asgn.rows[0].class_id]);

      let allowed = asgn.rows[0].teacher_id === teacherId || clsRec.rows[0]?.class_teacher_id === teacherId;

      if (!allowed && asgn.rows[0].subject_id && teacherId) {
        const subCheck = await query(
          'SELECT 1 FROM teacher_assignments WHERE teacher_id=$1 AND class_id=$2 AND subject_id=$3',
          [teacherId, asgn.rows[0].class_id, asgn.rows[0].subject_id]
        );
        if (subCheck.rowCount > 0) allowed = true;
      }

      if (!allowed) {
        throw new AppError('Permission denied to grade this assignment', 403);
      }
    }

    const sub = await query('SELECT * FROM assignment_submissions WHERE id=$1 AND assignment_id=$2', [req.params.submissionId, req.params.assignmentId]);
    if (!sub.rows[0]) throw new AppError('Submission not found', 404);

    await query(
      `UPDATE assignment_submissions SET marks_obtained=$1, teacher_remarks=$2, graded_by=$3, graded_at=NOW(), updated_at=NOW()
       WHERE id=$4`,
      [marks, teacher_remarks || null, req.user.id, req.params.submissionId]
    );

    const { rows } = await query('SELECT * FROM assignment_submissions WHERE id=$1', [req.params.submissionId]);
    res.json({ success: true, data: { submission: rows[0] } });
  })
);

export default router;
