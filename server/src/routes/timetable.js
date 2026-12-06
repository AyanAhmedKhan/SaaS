import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// day_of_week convention: 0 = Monday ... 6 = Sunday
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// GET /api/timetable — list entries with joins
router.get('/', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id, day, teacher_id } = req.query;

  // A deleted (inactive) teacher is shown as no teacher: teacher_id and teacher_name come back null
  let sql = `SELECT tt.id, tt.institute_id, tt.class_id, tt.subject_id, t.id AS teacher_id,
             tt.day_of_week, tt.period_number, tt.start_time, tt.end_time, tt.room,
             tt.academic_year_id, tt.created_at, tt.updated_at,
             c.name AS class_name, c.section,
             sub.name AS subject_name, t.name AS teacher_name
             FROM timetable tt
             JOIN classes c ON tt.class_id = c.id
             LEFT JOIN subjects sub ON tt.subject_id = sub.id
             LEFT JOIN teachers t ON tt.teacher_id = t.id AND t.status IS DISTINCT FROM 'inactive'
             WHERE tt.institute_id = $1`;
  const params = [instId];
  const empty = () => res.json({ success: true, data: { timetable: [] } });

  if (class_id) { params.push(class_id); sql += ` AND tt.class_id = $${params.length}`; }
  if (day) { params.push(day); sql += ` AND tt.day_of_week = $${params.length}`; }
  if (teacher_id) { params.push(teacher_id); sql += ` AND tt.teacher_id = $${params.length}`; }

  // scope for teachers (no teacher record → nothing, never the whole institute)
  if (req.user.role === 'faculty') {
    const tr = await query('SELECT id FROM teachers WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    if (!tr.rows[0]) return empty();
    params.push(tr.rows[0].id); sql += ` AND tt.teacher_id = $${params.length}`;
  }

  // scope for students (no student record → nothing, never the whole institute)
  if (req.user.role === 'student') {
    const sr = await query('SELECT class_id FROM students WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
    if (!sr.rows[0]?.class_id) return empty();
    params.push(sr.rows[0].class_id); sql += ` AND tt.class_id = $${params.length}`;
  }

  // scope for parents
  if (req.user.role === 'parent') {
    params.push(req.user.id);
    sql += ` AND tt.class_id IN (SELECT class_id FROM students WHERE parent_id = $${params.length})`;
  }

  sql += ' ORDER BY tt.day_of_week, tt.period_number, c.name, c.section';

  const { rows } = await query(sql, params);
  res.json({ success: true, data: { timetable: rows } });
}));

// GET /api/timetable/classes — distinct class/section combos
router.get('/classes', asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { rows } = await query(
    'SELECT id, name, section FROM classes WHERE institute_id=$1 ORDER BY name, section',
    [instId]
  );
  res.json({ success: true, data: { classes: rows } });
}));

// POST /api/timetable — create entry
router.post('/', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { class_id, subject_id, teacher_id, day_of_week, period_number, start_time, end_time, room, academic_year_id } = req.body;
  if (!class_id || day_of_week === undefined || period_number === undefined) throw new AppError('class_id, day_of_week and period_number required', 400);

  const id = `tt_${randomUUID().replace(/-/g, '').substring(0, 12)}`;
  await query(
    `INSERT INTO timetable (id, institute_id, class_id, subject_id, teacher_id, day_of_week, period_number, start_time, end_time, room, academic_year_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, instId, class_id, subject_id || null, teacher_id || null, day_of_week, period_number, start_time || null, end_time || null, room || null, academic_year_id || null]
  );

  const { rows } = await query('SELECT * FROM timetable WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_timetable', entityType: 'timetable', entityId: id, req });
  res.status(201).json({ success: true, data: { entry: rows[0] } });
}));

// POST /api/timetable/bulk — bulk upsert for a class
router.post('/bulk', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { class_id, entries } = req.body;
  if (!class_id || !Array.isArray(entries)) throw new AppError('class_id and entries[] required', 400);

  const cls = await query('SELECT academic_year_id FROM classes WHERE id=$1 AND institute_id=$2', [class_id, instId]);
  if (!cls.rows[0]) throw new AppError('Class not found', 404);

  // A teacher can't take two classes in the same period: refuse if any teacher in this
  // timetable is already booked in another class of the same academic year at that day/period
  const withTeacher = entries.filter(e => e.teacher_id);
  if (withTeacher.length) {
    const { rows: booked } = await query(
      `SELECT tt.teacher_id, tt.day_of_week, tt.period_number, t.name AS teacher_name, c.name AS class_name, c.section
       FROM timetable tt
       JOIN classes c ON c.id = tt.class_id
       JOIN teachers t ON t.id = tt.teacher_id AND t.status IS DISTINCT FROM 'inactive'
       WHERE tt.institute_id = $1 AND tt.class_id <> $2 AND c.academic_year_id = $3
         AND tt.teacher_id = ANY($4::text[])`,
      [instId, class_id, cls.rows[0].academic_year_id, [...new Set(withTeacher.map(e => e.teacher_id))]]
    );
    const clashes = withTeacher
      .map(e => booked.find(b => b.teacher_id === e.teacher_id
        && Number(b.day_of_week) === Number(e.day_of_week)
        && Number(b.period_number) === Number(e.period_number)))
      .filter(Boolean);
    if (clashes.length) {
      const describe = (b) => `${b.teacher_name} already teaches ${b.class_name}${b.section ? ` ${b.section}` : ''} on ${DAY_NAMES[b.day_of_week] || `day ${b.day_of_week}`}, period ${b.period_number}`;
      const extra = clashes.length - 3;
      throw new AppError(
        `Teacher double-booked: ${clashes.slice(0, 3).map(describe).join('; ')}${extra > 0 ? ` (and ${extra} more)` : ''}. Pick another teacher or period.`,
        409
      );
    }
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    // Delete existing entries for that class and re-insert
    await client.query('DELETE FROM timetable WHERE class_id=$1 AND institute_id=$2', [class_id, instId]);
    for (const e of entries) {
      const id = `tt_${randomUUID().replace(/-/g, '').substring(0, 12)}`;
      await client.query(
        `INSERT INTO timetable (id, institute_id, class_id, subject_id, teacher_id, day_of_week, period_number, start_time, end_time, room, academic_year_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, instId, class_id, e.subject_id||null, e.teacher_id||null, e.day_of_week, e.period_number, e.start_time||null, e.end_time||null, e.room||null, e.academic_year_id||null]
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  await logAudit({ instituteId: instId, userId: req.user.id, action: 'bulk_update_timetable', entityType: 'timetable', newValues: { class_id, count: entries.length }, req });
  res.json({ success: true, message: `${entries.length} timetable entries saved` });
}));

// PUT /api/timetable/:id
router.put('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { subject_id, teacher_id, day_of_week, period_number, start_time, end_time, room } = req.body;

  const existing = await query('SELECT * FROM timetable WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Timetable entry not found', 404);

  await query(
    `UPDATE timetable SET subject_id=COALESCE($1,subject_id), teacher_id=COALESCE($2,teacher_id),
     day_of_week=COALESCE($3,day_of_week), period_number=COALESCE($4,period_number), start_time=COALESCE($5,start_time),
     end_time=COALESCE($6,end_time), room=COALESCE($7,room), updated_at=NOW()
     WHERE id=$8 AND institute_id=$9`,
    [subject_id, teacher_id, day_of_week, period_number, start_time, end_time, room, req.params.id, instId]
  );

  const { rows } = await query('SELECT * FROM timetable WHERE id=$1', [req.params.id]);
  res.json({ success: true, data: { entry: rows[0] } });
}));

// DELETE /api/timetable/:id
router.delete('/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT id FROM timetable WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Timetable entry not found', 404);

  await query('DELETE FROM timetable WHERE id=$1', [req.params.id]);
  res.json({ success: true, message: 'Timetable entry deleted' });
}));

export default router;
