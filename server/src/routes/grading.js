import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

/** A grade band needs a grade and a 0-100 range whose minimum is not above its maximum. */
function checkGrade({ grade, min_percentage, max_percentage } = {}) {
  const min = Number(min_percentage), max = Number(max_percentage);
  if (!grade || min_percentage === undefined || max_percentage === undefined || min_percentage === null || max_percentage === null) {
    throw new AppError('grade, min_percentage, max_percentage required', 400);
  }
  if (Number.isNaN(min) || Number.isNaN(max) || min < 0 || max > 100 || min > max) {
    throw new AppError(`Grade ${grade}: the range must be between 0 and 100, with the minimum not above the maximum`, 400);
  }
}

// GET /api/grading — list grading system for the institute
router.get('/', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { rows } = await query(
    'SELECT * FROM grading_systems WHERE institute_id = $1 ORDER BY min_percentage DESC',
    [instId]
  );
  res.json({ success: true, data: { gradingSystems: rows } });
}));

// POST /api/grading — create a grade entry
router.post('/', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { grade, min_percentage, max_percentage, grade_point, name } = req.body;
  checkGrade({ grade, min_percentage, max_percentage });

  // grading_systems has a required "name" (the band's label; defaults to the grade) and no description column
  const id = `grd_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
  await query(
    `INSERT INTO grading_systems (id, institute_id, name, grade, min_percentage, max_percentage, grade_point)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, instId, name || grade, grade, min_percentage, max_percentage, grade_point ?? null]
  );

  const { rows } = await query('SELECT * FROM grading_systems WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_grade', entityType: 'grading_system', entityId: id, req });
  res.status(201).json({ success: true, data: { gradingSystem: rows[0] } });
}));

// POST /api/grading/bulk — bulk upsert grading system
router.post('/bulk', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { grades } = req.body;
  if (!Array.isArray(grades)) throw new AppError('grades[] required', 400);
  grades.forEach((g) => checkGrade(g || {}));

  const client = await getClient();
  try {
    await client.query('BEGIN');
    // replace entire grading system
    await client.query('DELETE FROM grading_systems WHERE institute_id=$1', [instId]);
    for (const g of grades) {
      const id = `grd_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
      await client.query(
        `INSERT INTO grading_systems (id, institute_id, name, grade, min_percentage, max_percentage, grade_point)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, instId, g.name || g.grade, g.grade, g.min_percentage, g.max_percentage, g.grade_point ?? null]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  await logAudit({ instituteId: instId, userId: req.user.id, action: 'bulk_update_grading', entityType: 'grading_system', req });
  const { rows } = await query('SELECT * FROM grading_systems WHERE institute_id=$1 ORDER BY min_percentage DESC', [instId]);
  res.json({ success: true, data: { gradingSystems: rows } });
}));

// PUT /api/grading/:id — update grade entry
router.put('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const existing = await query('SELECT id FROM grading_systems WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Grade entry not found', 404);

  const { grade, min_percentage, max_percentage, grade_point, name } = req.body;
  await query(
    `UPDATE grading_systems SET grade=COALESCE($1,grade), min_percentage=COALESCE($2,min_percentage),
     max_percentage=COALESCE($3,max_percentage), grade_point=COALESCE($4,grade_point),
     name=COALESCE($5,name)
     WHERE id=$6 AND institute_id=$7`,
    [grade || null, min_percentage ?? null, max_percentage ?? null, grade_point ?? null, name || null, req.params.id, instId]
  );

  const { rows } = await query('SELECT * FROM grading_systems WHERE id=$1', [req.params.id]);
  res.json({ success: true, data: { gradingSystem: rows[0] } });
}));

// DELETE /api/grading/:id
router.delete('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT id FROM grading_systems WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Grade entry not found', 404);

  await query('DELETE FROM grading_systems WHERE id=$1', [req.params.id]);
  res.json({ success: true, message: 'Grade entry deleted' });
}));

export default router;
