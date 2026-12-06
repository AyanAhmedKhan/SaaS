import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit, checkFacultyPermission } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// GET /api/remarks — list remarks for a student
router.get('/', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { student_id, teacher_id, remark_type, page = '1', limit = '20' } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const params = [instId];

  let sql = `SELECT tr.*, s.name AS student_name, s.roll_number,
             t.name AS teacher_name, c.name AS class_name, c.section
             FROM teacher_remarks tr
             JOIN students s ON tr.student_id = s.id
             JOIN teachers t ON tr.teacher_id = t.id
             LEFT JOIN classes c ON s.class_id = c.id
             WHERE tr.institute_id = $1`;

  if (student_id) { params.push(student_id); sql += ` AND tr.student_id = $${params.length}`; }
  if (teacher_id) { params.push(teacher_id); sql += ` AND tr.teacher_id = $${params.length}`; }
  if (remark_type) { params.push(remark_type); sql += ` AND tr.remark_type = $${params.length}`; }

  // scope for teachers
  if (req.user.role === 'faculty') {
    const tr = await query('SELECT id FROM teachers WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    if (tr.rows[0]) { params.push(tr.rows[0].id); sql += ` AND tr.teacher_id = $${params.length}`; }
  }

  // scope for students (fail closed: no student profile → no remarks)
  if (req.user.role === 'student') {
    const sr = await query('SELECT id FROM students WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    if (!sr.rows[0]) return res.json({ success: true, data: { remarks: [] } });
    params.push(sr.rows[0].id); sql += ` AND tr.student_id = $${params.length}`;
  }

  // scope for parents — their children only, and only remarks the teacher marked visible to parents
  if (req.user.role === 'parent') {
    params.push(req.user.id);
    sql += ` AND tr.student_id IN (SELECT id FROM students WHERE parent_id = $${params.length})`;
    sql += ` AND COALESCE(tr.is_visible_to_parent, true)`;
  }

  sql += ` ORDER BY tr.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
  params.push(parseInt(limit), offset);

  const { rows } = await query(sql, params);
  res.json({ success: true, data: { remarks: rows } });
}));

// POST /api/remarks — create remark
router.post('/', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { student_id, remark_type, content, subject_id, is_visible_to_parent, academic_year_id } = req.body;
  if (!student_id || !content) throw new AppError('student_id and content required', 400);

  // Get student class
  const studentReq = await query('SELECT class_id FROM students WHERE id=$1 AND institute_id=$2', [student_id, instId]);
  if (!studentReq.rows[0]) throw new AppError('Student not found', 404);
  const studentClassId = studentReq.rows[0].class_id;

  // resolve teacher_id
  let teacher_id = null;
  if (['faculty'].includes(req.user.role)) {
    const tr = await query('SELECT id FROM teachers WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    if (tr.rows[0]) {
      teacher_id = tr.rows[0].id;

      // Faculty Permission Check via dynamic matrix
      const hasPermission = await checkFacultyPermission(req, studentClassId, 'manage_remarks');

      if (!hasPermission) {
        // If no global manage_remarks power, check if they are at least a subject teacher
        const subjectTeacherCheck = await query(
          'SELECT subject_id FROM teacher_assignments WHERE teacher_id=$1 AND class_id=$2',
          [teacher_id, studentClassId]
        );

        if (subjectTeacherCheck.rowCount === 0) {
          throw new AppError('You are not assigned to teach this class', 403);
        }

        // If they are a subject teacher without global remark power, they can ONLY add 'subject' remarks 
        // (assuming they don't have manage_remarks = true globally, we restrict them strictly)
        // *Note: if Institute Admin gave them "manage_remarks: true", they would bypass this block completely.*
        if (remark_type !== 'subject') {
          throw new AppError('You do not have permission to add general remarks. You can only add subject-specific remarks.', 403);
        }
        if (!subject_id || !subjectTeacherCheck.rows.some(r => r.subject_id === subject_id)) {
          throw new AppError('Invalid subject_id or you do not teach this subject to this class', 403);
        }
      }
    }
  }
  if (!teacher_id && req.user.role === 'super_admin') teacher_id = req.body.teacher_id;
  if (!teacher_id && req.user.role === 'institute_admin') {
    // Admin remark: credit the student's class teacher, else the first active teacher
    const adminTeacher = await query(
      `SELECT c.class_teacher_id AS id FROM students s JOIN classes c ON c.id = s.class_id
       WHERE s.id = $1 AND c.class_teacher_id IS NOT NULL
       UNION ALL
       SELECT id FROM (SELECT id FROM teachers WHERE institute_id = $2 AND status = 'active' ORDER BY created_at LIMIT 1) t
       LIMIT 1`,
      [req.body.student_id, instId]
    );
    teacher_id = adminTeacher.rows[0]?.id;
  }
  if (!teacher_id) throw new AppError('Add at least one teacher before writing remarks', 400);

  // Resolve academic_year_id if not provided
  let ayId = academic_year_id;
  if (!ayId) {
    const ayRes = await query("SELECT id FROM academic_years WHERE institute_id=$1 AND is_current=true LIMIT 1", [instId]);
    ayId = ayRes.rows[0]?.id;
  }
  if (!ayId) throw new AppError('academic_year_id required (no current academic year found)', 400);

  const id = `rmk_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
  await query(
    `INSERT INTO teacher_remarks (id, institute_id, student_id, teacher_id, subject_id, remark_type, content, is_visible_to_parent, academic_year_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, instId, student_id, teacher_id, subject_id || null, remark_type || 'general', content, is_visible_to_parent !== undefined ? is_visible_to_parent : true, ayId]
  );

  const { rows } = await query('SELECT * FROM teacher_remarks WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_remark', entityType: 'teacher_remark', entityId: id, req });
  res.status(201).json({ success: true, data: { remark: rows[0] } });
}));

// PUT /api/remarks/:id — update remark
router.put('/:id', authorize('institute_admin', 'faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const existing = await query('SELECT * FROM teacher_remarks WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Remark not found', 404);

  // Determine if faculty owns this remark
  if (req.user.role === 'faculty') {
    const tr = await query('SELECT id FROM teachers WHERE user_id=$1', [req.user.id]);
    if (!tr.rows[0] || tr.rows[0].id !== existing.rows[0].teacher_id) {
      throw new AppError('You can only edit your own remarks', 403);
    }
  }

  const { remark_type, content, is_visible_to_parent } = req.body;
  await query(
    `UPDATE teacher_remarks SET remark_type=COALESCE($1,remark_type), content=COALESCE($2,content),
     is_visible_to_parent=COALESCE($3,is_visible_to_parent)
     WHERE id=$4 AND institute_id=$5`,
    [remark_type, content, is_visible_to_parent, req.params.id, instId]
  );

  const { rows } = await query('SELECT * FROM teacher_remarks WHERE id=$1', [req.params.id]);
  res.json({ success: true, data: { remark: rows[0] } });
}));

// DELETE /api/remarks/:id
router.delete('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT id FROM teacher_remarks WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Remark not found', 404);

  await query('DELETE FROM teacher_remarks WHERE id=$1', [req.params.id]);
  res.json({ success: true, message: 'Remark deleted' });
}));

export default router;
