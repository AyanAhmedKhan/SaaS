import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// Limit reads to the caller's own class(es) for students and parents,
// and to the classes a teacher teaches (assignments, class teacher, timetable) for faculty
function scopeToOwnClasses(req, params) {
  if (req.user.role === 'student') {
    params.push(req.user.id);
    return ` AND sy.class_id IN (SELECT class_id FROM students WHERE user_id = $${params.length})`;
  }
  if (req.user.role === 'parent') {
    params.push(req.user.id);
    return ` AND sy.class_id IN (SELECT class_id FROM students WHERE parent_id = $${params.length})`;
  }
  if (req.user.role === 'faculty') {
    params.push(req.user.id);
    const p = `$${params.length}`;
    return ` AND sy.class_id IN (
      SELECT ta.class_id FROM teacher_assignments ta JOIN teachers t ON t.id = ta.teacher_id WHERE t.user_id = ${p}
      UNION SELECT cs.class_id FROM class_subjects cs JOIN teachers t ON t.id = cs.teacher_id WHERE t.user_id = ${p}
      UNION SELECT c.id FROM classes c JOIN teachers t ON t.id = c.class_teacher_id WHERE t.user_id = ${p}
      UNION SELECT tt.class_id FROM timetable tt JOIN teachers t ON t.id = tt.teacher_id WHERE t.user_id = ${p})`;
  }
  return '';
}

// Faculty may edit a class's syllabus only if they teach that class + subject or are its class teacher
async function assertFacultyCanEdit(req, classId, subjectId) {
  if (req.user.role !== 'faculty') return;
  const { rows } = await query(
    `SELECT 1 FROM teachers t WHERE t.user_id = $1 AND (
       EXISTS (SELECT 1 FROM teacher_assignments ta WHERE ta.teacher_id = t.id AND ta.class_id = $2 AND ta.subject_id = $3)
       OR EXISTS (SELECT 1 FROM class_subjects cs WHERE cs.teacher_id = t.id AND cs.class_id = $2 AND cs.subject_id = $3)
       OR EXISTS (SELECT 1 FROM classes c WHERE c.class_teacher_id = t.id AND c.id = $2))`,
    [req.user.id, classId, subjectId]
  );
  if (!rows[0]) throw new AppError('You can only edit the syllabus of subjects you teach', 403);
}

// GET /api/syllabus — list with filters
router.get('/', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id, subject_id, status } = req.query;

  let sql = `SELECT sy.*, c.name AS class_name, c.section, sub.name AS subject_name
             FROM syllabus sy
             JOIN classes c ON sy.class_id = c.id
             JOIN subjects sub ON sy.subject_id = sub.id
             WHERE sy.institute_id = $1`;
  const params = [instId];

  if (class_id) { params.push(class_id); sql += ` AND sy.class_id = $${params.length}`; }
  if (subject_id) { params.push(subject_id); sql += ` AND sy.subject_id = $${params.length}`; }
  if (status && status !== 'all') { params.push(status); sql += ` AND sy.status = $${params.length}`; }
  sql += scopeToOwnClasses(req, params);

  sql += ' ORDER BY c.name, sub.name, sy.unit_name';
  const { rows } = await query(sql, params);
  res.json({ success: true, data: { syllabus: rows } });
}));

// GET /api/syllabus/summary — completion overview per subject
router.get('/summary', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id } = req.query;
  const params = [instId];

  let sql = `SELECT sub.name AS subject, c.name AS class_name, c.section,
             COUNT(*) AS total_topics,
             COUNT(*) FILTER (WHERE sy.status = 'completed') AS completed,
             COUNT(*) FILTER (WHERE sy.status = 'in_progress') AS in_progress,
             COUNT(*) FILTER (WHERE sy.status = 'not_started') AS not_started,
             ROUND(AVG(sy.completion_percentage)::numeric, 1) AS avg_completion
             FROM syllabus sy
             JOIN subjects sub ON sy.subject_id = sub.id
             JOIN classes c ON sy.class_id = c.id
             WHERE sy.institute_id = $1`;

  if (class_id) { params.push(class_id); sql += ` AND sy.class_id = $${params.length}`; }
  sql += scopeToOwnClasses(req, params);
  sql += ' GROUP BY sub.name, c.name, c.section ORDER BY c.name, sub.name';
  const { rows } = await query(sql, params);
  res.json({ success: true, data: { summary: rows } });
}));

// POST /api/syllabus — create topic
router.post('/', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { class_id, subject_id, academic_year_id, unit, topic, description, status, completion_percentage } = req.body;
  if (!class_id || !subject_id || !topic) throw new AppError('class_id, subject_id, and topic required', 400);

  const classResult = await query(
    'SELECT academic_year_id FROM classes WHERE id=$1 AND institute_id=$2',
    [class_id, instId]
  );
  if (!classResult.rows[0]) throw new AppError('Invalid class_id for this institute', 400);
  const subjectResult = await query('SELECT 1 FROM subjects WHERE id=$1 AND institute_id=$2', [subject_id, instId]);
  if (!subjectResult.rows[0]) throw new AppError('Invalid subject_id for this institute', 400);
  await assertFacultyCanEdit(req, class_id, subject_id);

  const classAcademicYearId = classResult.rows[0].academic_year_id;
  if (academic_year_id && academic_year_id !== classAcademicYearId) {
    throw new AppError('academic_year_id does not match selected class', 400);
  }

  const id = `syl_${randomUUID().replace(/-/g, '').substring(0, 12)}`;
  await query(
    `INSERT INTO syllabus (id, institute_id, class_id, subject_id, academic_year_id, unit_name, topic_name, description, status, completion_percentage)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, instId, class_id, subject_id, classAcademicYearId, unit?.trim() || 'General', topic, description || null, status || 'not_started', completion_percentage || 0]
  );

  const { rows } = await query('SELECT * FROM syllabus WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_syllabus', entityType: 'syllabus', entityId: id, req });
  res.status(201).json({ success: true, data: { syllabus: rows[0] } });
}));

// PUT /api/syllabus/:id — update topic / mark progress
router.put('/:id', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const existing = await query('SELECT * FROM syllabus WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Syllabus entry not found', 404);
  await assertFacultyCanEdit(req, existing.rows[0].class_id, existing.rows[0].subject_id);

  const { unit, topic, description, status, completion_percentage } = req.body;
  await query(
    `UPDATE syllabus SET unit_name=COALESCE($1,unit_name), topic_name=COALESCE($2,topic_name), description=COALESCE($3,description),
     status=COALESCE($4,status), completion_percentage=COALESCE($5,completion_percentage), updated_at=NOW()
     WHERE id=$6 AND institute_id=$7`,
    [unit, topic, description, status, completion_percentage, req.params.id, instId]
  );

  const { rows } = await query('SELECT * FROM syllabus WHERE id=$1', [req.params.id]);
  res.json({ success: true, data: { syllabus: rows[0] } });
}));

// DELETE /api/syllabus/:id
router.delete('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT id FROM syllabus WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Syllabus entry not found', 404);

  await query('DELETE FROM syllabus WHERE id=$1', [req.params.id]);
  res.json({ success: true, message: 'Syllabus entry deleted' });
}));

export default router;
