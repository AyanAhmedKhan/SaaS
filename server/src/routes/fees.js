import { Router } from 'express';
import { randomUUID } from 'crypto';
import { query, getClient } from '../db/connection.js';
import { authenticate, authorize, requireInstitute, logAudit } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

// ── Shared fee-dues SQL (also used by reports, dashboard and student profile) ──

/** Today's date in India, in SQL. */
export const TODAY_IST_SQL = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;

/** Round a money expression to 2 decimals but keep it a JS number (DOUBLE PRECISION). */
export const money = (expr) => `ROUND((${expr})::numeric, 2)::double precision`;

/** Whole months from the start of the fee's academic year to today (IST); 0 before the year starts. */
const monthsIntoYearSql = (fs) => `COALESCE((
    SELECT GREATEST(0, (EXTRACT(YEAR FROM a.span) * 12 + EXTRACT(MONTH FROM a.span))::int)
    FROM (SELECT AGE(${TODAY_IST_SQL}::timestamp, ay_.start_date::timestamp) AS span
          FROM academic_years ay_ WHERE ay_.id = ${fs}.academic_year_id) a
  ), 0)`;

/**
 * Amount of one fee structure due so far for one student: amount × periods started since the start
 * of the fee's academic year (monthly ≤ 12, quarterly ≤ 4, half-yearly ≤ 2, yearly / one-time 1).
 */
export const feeDueSoFarSql = (fs = 'fs') => {
  const m = monthsIntoYearSql(fs);
  return `(${fs}.amount * (CASE ${fs}.frequency
      WHEN 'monthly' THEN LEAST(12, ${m} + 1)
      WHEN 'quarterly' THEN LEAST(4, ${m} / 3 + 1)
      WHEN 'half_yearly' THEN LEAST(2, ${m} / 6 + 1)
      ELSE 1 END))`;
};

/** Full amount of one fee structure for the whole academic year (the most that can be paid). */
export const feeYearTotalSql = (fs = 'fs') => `(${fs}.amount * (CASE ${fs}.frequency
    WHEN 'monthly' THEN 12 WHEN 'quarterly' THEN 4 WHEN 'half_yearly' THEN 2 ELSE 1 END))`;

/** Structure belongs to the institute's current academic year (any year if none is marked current). */
export const feeInCurrentYearSql = (fs = 'fs') => `${fs}.academic_year_id = COALESCE(
    (SELECT ay_c.id FROM academic_years ay_c
     WHERE ay_c.institute_id = ${fs}.institute_id AND ay_c.is_current
     ORDER BY ay_c.start_date DESC LIMIT 1),
    ${fs}.academic_year_id)`;

/** Fee structure applies to the student: same institute, their class or all classes, active, current year. */
export const feeAppliesSql = (fs = 'fs', s = 's') => `(${fs}.institute_id = ${s}.institute_id
    AND (${fs}.class_id = ${s}.class_id OR ${fs}.class_id IS NULL)
    AND COALESCE(${fs}.is_active, true)
    AND ${feeInCurrentYearSql(fs)})`;

/**
 * One row per (student, applicable fee structure): amount_due (so far), year_total, total_paid,
 * pending_amount (never negative). `inst` is the SQL placeholder holding the institute id;
 * `studentWhere` filters students (alias s).
 */
export function feeDuesSql({ inst = '$1', studentWhere = "s.status = 'active'" } = {}) {
  return `SELECT d.*, ${money('GREATEST(d.amount_due - d.total_paid, 0)')} AS pending_amount
    FROM (
      SELECT s.id AS student_id, fs.id AS fee_structure_id,
        ${money(feeDueSoFarSql('fs'))} AS amount_due,
        ${money(feeYearTotalSql('fs'))} AS year_total,
        ${money('COALESCE(p.total_paid, 0)')} AS total_paid
      FROM students s
      JOIN fee_structures fs ON ${feeAppliesSql('fs', 's')}
      LEFT JOIN (SELECT student_id, fee_structure_id, SUM(paid_amount) AS total_paid
                 FROM fee_payments WHERE institute_id = ${inst}
                 GROUP BY student_id, fee_structure_id) p
        ON p.student_id = s.id AND p.fee_structure_id = fs.id
      WHERE s.institute_id = ${inst} AND ${studentWhere}
    ) d`;
}

// ── Payment helpers ──

const EPS = 0.005;
const RECEIPT_PREFIX = 'ORB';
const roundMoney = (n) => Math.round(Number(n) * 100) / 100;
const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const isIsoDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);

function parsePositiveAmount(value, label) {
  const amount = Number(value);
  if (value === '' || value === null || value === undefined || !Number.isFinite(amount) || amount <= 0) {
    throw new AppError(`${label} must be more than zero.`, 400);
  }
  return roundMoney(amount);
}

function parseOptionalDate(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (!isIsoDate(String(value).slice(0, 10))) throw new AppError(`Invalid ${label}.`, 400);
  return String(value).slice(0, 10);
}

function parsePaidDate(value) {
  const date = parseOptionalDate(value, 'payment date');
  if (date && date > istToday()) throw new AppError("Payment date can't be in the future.", 400);
  return date;
}

const cleanReceipt = (v) => (v === undefined || v === null ? '' : String(v).trim());

/** Serialises fee payments of one institute so balance checks and receipt numbers can't race. */
async function lockInstituteFees(client, instId) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`fee_payments:${instId}`]);
}

/** "2026-27" from the academic year's dates, falling back to its name. */
function academicYearLabel(ay) {
  const start = String(ay?.start_date || '').slice(0, 4);
  const end = String(ay?.end_date || '').slice(0, 4);
  if (/^\d{4}$/.test(start) && /^\d{4}$/.test(end)) return start === end ? start : `${start}-${end.slice(2)}`;
  const fromName = String(ay?.name || '').replace(/[^0-9A-Za-z-]/g, '');
  return fromName || istToday().slice(0, 4);
}

/** Next sequential receipt number for the institute, e.g. ORB/2026-27/000123. Call under lockInstituteFees. */
async function nextReceiptNumber(client, instId, academicYearId) {
  const ay = await client.query('SELECT name, start_date, end_date FROM academic_years WHERE id = $1', [academicYearId]);
  const prefix = `${RECEIPT_PREFIX}/${academicYearLabel(ay.rows[0])}/`;
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(SUBSTRING(receipt_number FROM '([0-9]+)$')::bigint), 0) + 1 AS next
     FROM fee_payments WHERE institute_id = $1 AND receipt_number LIKE $2`,
    [instId, `${prefix}%`]
  );
  return `${prefix}${String(rows[0].next).padStart(6, '0')}`;
}

async function assertReceiptFree(client, instId, receipt, exceptPaymentId) {
  const { rows } = await client.query(
    'SELECT id FROM fee_payments WHERE institute_id = $1 AND receipt_number = $2 AND ($3::text IS NULL OR id <> $3) LIMIT 1',
    [instId, receipt, exceptPaymentId || null]
  );
  if (rows[0]) throw new AppError(`Receipt number ${receipt} is already used by another payment.`, 400);
}

/** Fee structure with what is due so far, the year total and what the student already paid (excluding one payment). */
async function loadFeeBalance(client, instId, studentId, feeStructureId, exceptPaymentId) {
  const { rows } = await client.query(
    `SELECT fs.*,
       ${money(feeDueSoFarSql('fs'))} AS amount_due,
       ${money(feeYearTotalSql('fs'))} AS year_total,
       COALESCE((SELECT SUM(x.paid_amount) FROM fee_payments x
                 WHERE x.student_id = $3 AND x.fee_structure_id = fs.id
                   AND ($4::text IS NULL OR x.id <> $4)), 0) AS paid_so_far
     FROM fee_structures fs WHERE fs.id = $1 AND fs.institute_id = $2`,
    [feeStructureId, instId, studentId, exceptPaymentId || null]
  );
  if (!rows[0]) throw new AppError('Fee structure not found', 404);
  const fee = rows[0];
  return {
    structure: fee,
    amountDue: roundMoney(fee.amount_due),
    yearTotal: roundMoney(fee.year_total),
    paidSoFar: roundMoney(fee.paid_so_far),
  };
}

const formatRupees = (n) => `₹${roundMoney(n).toLocaleString('en-IN')}`;

/** Columns for ledger rows: the payment, student/class/fee details and the running balance of that fee. */
const PAYMENT_COLUMNS = `fp.*, s.name AS student_name, s.roll_number, s.class_id,
  c.name AS class_name, c.section,
  fs.name AS fee_name, fs.fee_type, fs.frequency, fs.amount AS total_fee_amount,
  u.name AS recorded_by_name,
  ${money(feeDueSoFarSql('fs'))} AS fee_amount_due,
  ${money(feeYearTotalSql('fs'))} AS fee_year_total,
  ${money(`COALESCE((SELECT SUM(x.paid_amount) FROM fee_payments x
            WHERE x.student_id = fp.student_id AND x.fee_structure_id = fp.fee_structure_id), 0)`)} AS fee_total_paid`;

const PAYMENT_FROM = `FROM fee_payments fp
  JOIN students s ON fp.student_id = s.id
  LEFT JOIN classes c ON s.class_id = c.id
  JOIN fee_structures fs ON fp.fee_structure_id = fs.id
  LEFT JOIN users u ON fp.recorded_by = u.id`;

const LEDGER_ROLES = ['institute_admin', 'super_admin', 'accountant', 'student', 'parent'];
const pickPayment = (p) => p && ({
  student_id: p.student_id, fee_structure_id: p.fee_structure_id, paid_amount: p.paid_amount,
  payment_method: p.payment_method, receipt_number: p.receipt_number, paid_date: p.paid_date,
  due_date: p.due_date, status: p.status, remarks: p.remarks,
});

// ── Fee Structures ──

// GET /api/fees/structures — list fee structures
router.get('/structures', authorize('institute_admin', 'super_admin', 'accountant'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id, academic_year_id, fee_type } = req.query;
  const params = [instId];

  let sql = `SELECT fs.*, fs.frequency, c.name AS class_name, c.section, ay.name AS academic_year
             FROM fee_structures fs
             LEFT JOIN classes c ON fs.class_id = c.id
             LEFT JOIN academic_years ay ON fs.academic_year_id = ay.id
             WHERE fs.institute_id = $1`;

  if (class_id) { params.push(class_id); sql += ` AND fs.class_id = $${params.length}`; }
  if (academic_year_id) { params.push(academic_year_id); sql += ` AND fs.academic_year_id = $${params.length}`; }
  if (fee_type) { params.push(fee_type); sql += ` AND fs.fee_type = $${params.length}`; }

  sql += ' ORDER BY c.name, fs.fee_type';
  const { rows } = await query(sql, params);
  res.json({ success: true, data: { structures: rows } });
}));

async function assertClassInInstitute(classId, instId) {
  if (!classId) return;
  const { rows } = await query('SELECT id FROM classes WHERE id = $1 AND institute_id = $2', [classId, instId]);
  if (!rows[0]) throw new AppError('Class not found', 400);
}

// POST /api/fees/structures — create
router.post('/structures', authorize('institute_admin', 'super_admin', 'accountant'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { name, class_id, academic_year_id, fee_type, frequency, description, installments_allowed } = req.body;
  if (!fee_type || !name || !String(name).trim()) throw new AppError('name, fee_type, amount required', 400);
  const amount = parsePositiveAmount(req.body.amount, 'Amount');
  const dueDate = parseOptionalDate(req.body.due_date, 'due date');
  await assertClassInInstitute(class_id, instId);

  // Auto-resolve academic_year_id from current year if not provided
  let ayId = academic_year_id;
  if (!ayId) {
    const ayRes = await query("SELECT id FROM academic_years WHERE institute_id=$1 AND is_current=true LIMIT 1", [instId]);
    ayId = ayRes.rows[0]?.id;
  }
  if (!ayId) throw new AppError('academic_year_id required (no current academic year found)', 400);

  const id = `fs_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
  await query(
    `INSERT INTO fee_structures (id, institute_id, class_id, academic_year_id, name, fee_type, amount, frequency, due_date, description, installments_allowed)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, instId, class_id || null, ayId, String(name).trim(), fee_type, amount, frequency || 'one_time', dueDate, description || null, installments_allowed || false]
  );

  const { rows } = await query('SELECT * FROM fee_structures WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'create_fee_structure', entityType: 'fee_structure', entityId: id, req });
  res.status(201).json({ success: true, data: { structure: rows[0] } });
}));

// PUT /api/fees/structures/:id — update. Fields sent are set as given, so class_id / due_date may be cleared (null).
router.put('/structures/:id', authorize('institute_admin', 'super_admin', 'accountant'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const existing = await query('SELECT * FROM fee_structures WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Fee structure not found', 404);
  const before = existing.rows[0];
  const body = req.body || {};

  const next = {
    name: body.name && String(body.name).trim() ? String(body.name).trim() : before.name,
    class_id: has(body, 'class_id') ? (body.class_id || null) : before.class_id,
    fee_type: body.fee_type || before.fee_type,
    amount: has(body, 'amount') ? parsePositiveAmount(body.amount, 'Amount') : before.amount,
    frequency: body.frequency || before.frequency,
    due_date: has(body, 'due_date') ? parseOptionalDate(body.due_date, 'due date') : before.due_date,
    description: has(body, 'description') ? (body.description || null) : before.description,
    installments_allowed: has(body, 'installments_allowed') ? !!body.installments_allowed : before.installments_allowed,
    is_active: has(body, 'is_active') ? !!body.is_active : before.is_active,
  };
  await assertClassInInstitute(next.class_id, instId);

  await query(
    `UPDATE fee_structures SET name=$1, class_id=$2, fee_type=$3, amount=$4, frequency=$5,
     due_date=$6, description=$7, installments_allowed=$8, is_active=$9, updated_at=NOW()
     WHERE id=$10 AND institute_id=$11`,
    [next.name, next.class_id, next.fee_type, next.amount, next.frequency, next.due_date,
      next.description, next.installments_allowed, next.is_active, req.params.id, instId]
  );

  const { rows } = await query('SELECT * FROM fee_structures WHERE id=$1', [req.params.id]);
  const pick = (s) => ({ name: s.name, class_id: s.class_id, fee_type: s.fee_type, amount: s.amount, frequency: s.frequency, due_date: s.due_date, is_active: s.is_active });
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'update_fee_structure', entityType: 'fee_structure', entityId: req.params.id, oldValues: pick(before), newValues: pick(rows[0]), req });
  res.json({ success: true, data: { structure: rows[0] } });
}));

// DELETE /api/fees/structures/:id
router.delete('/structures/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT id FROM fee_structures WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Fee structure not found', 404);

  await query('DELETE FROM fee_structures WHERE id=$1', [req.params.id]);
  res.json({ success: true, message: 'Fee structure deleted' });
}));

// ── Fee Payments ──

// GET /api/fees/payments — list payments with filters, search and paging
router.get('/payments', authorize(...LEDGER_ROLES), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { student_id, class_id, fee_structure_id, status, search } = req.query;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
  const offset = (page - 1) * limit;
  const params = [instId];

  let where = 'WHERE fp.institute_id = $1';
  if (student_id) { params.push(student_id); where += ` AND fp.student_id = $${params.length}`; }
  if (class_id) { params.push(class_id); where += ` AND s.class_id = $${params.length}`; }
  if (fee_structure_id) { params.push(fee_structure_id); where += ` AND fp.fee_structure_id = $${params.length}`; }
  if (status) { params.push(status); where += ` AND fp.status = $${params.length}`; }
  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    const p = `$${params.length}`;
    where += ` AND (s.name ILIKE ${p} OR s.roll_number ILIKE ${p} OR fp.receipt_number ILIKE ${p})`;
  }

  // Students and parents only see their own / their children's payments. The filter is on the
  // joined student row, so a login without a matching student gets an empty list (fails closed).
  if (req.user.role === 'student') { params.push(req.user.id); where += ` AND s.user_id = $${params.length}`; }
  if (req.user.role === 'parent') { params.push(req.user.id); where += ` AND s.parent_id = $${params.length}`; }

  const [dataRes, countRes] = await Promise.all([
    query(
      `SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM} ${where}
       ORDER BY fp.paid_date DESC NULLS LAST, fp.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    ),
    query(`SELECT COUNT(*) AS count ${PAYMENT_FROM} ${where}`, params),
  ]);
  const total = parseInt(countRes.rows[0].count);

  res.json({
    success: true,
    data: {
      payments: dataRes.rows,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    },
  });
}));

// POST /api/fees/payments — record a payment (manual cash/cheque/UPI)
router.post('/payments', authorize('institute_admin', 'super_admin', 'accountant'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const { student_id, fee_structure_id, payment_method, remarks } = req.body;
  if (!student_id || !fee_structure_id) throw new AppError('student_id, fee_structure_id, paid_amount required', 400);
  const paidAmount = parsePositiveAmount(req.body.paid_amount, 'Paid amount');
  const paidDate = parsePaidDate(req.body.paid_date);
  const dueDate = parseOptionalDate(req.body.due_date, 'due date');
  const manualReceipt = cleanReceipt(req.body.receipt_number);

  const id = `pay_${randomUUID().replace(/-/g, '').substring(0, 10)}`;
  let status;
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await lockInstituteFees(client, instId);

    const studentRes = await client.query('SELECT id FROM students WHERE id=$1 AND institute_id=$2', [student_id, instId]);
    if (!studentRes.rows[0]) throw new AppError('Student not found', 404);

    const fee = await loadFeeBalance(client, instId, student_id, fee_structure_id, null);
    const remaining = roundMoney(fee.yearTotal - fee.paidSoFar);
    if (paidAmount > remaining + EPS) {
      throw new AppError(remaining > 0
        ? `Amount is more than the remaining balance of ${formatRupees(remaining)} for this fee.`
        : 'This fee is already fully paid.', 400);
    }
    status = fee.paidSoFar + paidAmount >= fee.amountDue - EPS ? 'paid' : 'partial';

    if (manualReceipt) await assertReceiptFree(client, instId, manualReceipt, null);
    const receipt = manualReceipt || await nextReceiptNumber(client, instId, fee.structure.academic_year_id);

    await client.query(
      `INSERT INTO fee_payments (id, institute_id, student_id, fee_structure_id, academic_year_id, amount, paid_amount, due_date, paid_date, payment_method, receipt_number, remarks, recorded_by, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::date, ${TODAY_IST_SQL}),COALESCE($9::date, ${TODAY_IST_SQL}),$10,$11,$12,$13,$14)`,
      [id, instId, student_id, fee_structure_id, fee.structure.academic_year_id, fee.structure.amount, paidAmount,
        dueDate || fee.structure.due_date || null, paidDate, payment_method || 'cash', receipt, remarks || null, req.user.id, status]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const { rows } = await query('SELECT * FROM fee_payments WHERE id=$1', [id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'record_payment', entityType: 'fee_payment', entityId: id, newValues: pickPayment(rows[0]), req });
  res.status(201).json({ success: true, data: { payment: rows[0] } });
}));

// PUT /api/fees/payments/:id — update amount, date, method, receipt, remarks. Student and fee can't change.
router.put('/payments/:id', authorize('institute_admin', 'super_admin', 'accountant'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.body.institute_id : req.instituteId;
  const body = req.body || {};

  let before;
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await lockInstituteFees(client, instId);

    const existing = await client.query('SELECT * FROM fee_payments WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
    if (!existing.rows[0]) throw new AppError('Fee payment not found', 404);
    before = existing.rows[0];

    if ((body.student_id && body.student_id !== before.student_id) ||
        (body.fee_structure_id && body.fee_structure_id !== before.fee_structure_id)) {
      throw new AppError("The student and fee of a saved payment can't be changed. Delete it and record a new payment instead.", 400);
    }

    const paidAmount = has(body, 'paid_amount') ? parsePositiveAmount(body.paid_amount, 'Paid amount') : roundMoney(before.paid_amount);
    const paidDate = has(body, 'paid_date') ? (parsePaidDate(body.paid_date) || before.paid_date) : before.paid_date;
    const dueDate = has(body, 'due_date') ? (parseOptionalDate(body.due_date, 'due date') || before.due_date) : before.due_date;

    const fee = await loadFeeBalance(client, instId, before.student_id, before.fee_structure_id, before.id);
    const remaining = roundMoney(fee.yearTotal - fee.paidSoFar);
    // Only an increase is checked, so older over-payments can still have other details corrected
    if (paidAmount > roundMoney(before.paid_amount) + EPS && paidAmount > remaining + EPS) {
      throw new AppError(`Amount is more than the remaining balance of ${formatRupees(Math.max(remaining, 0))} for this fee.`, 400);
    }
    const status = fee.paidSoFar + paidAmount >= fee.amountDue - EPS ? 'paid' : 'partial';

    const manualReceipt = cleanReceipt(body.receipt_number);
    if (manualReceipt && manualReceipt !== before.receipt_number) await assertReceiptFree(client, instId, manualReceipt, before.id);
    const receipt = manualReceipt || before.receipt_number || await nextReceiptNumber(client, instId, fee.structure.academic_year_id);

    await client.query(
      `UPDATE fee_payments SET paid_amount=$1, payment_method=$2, receipt_number=$3, remarks=$4,
       due_date=COALESCE($5::date, due_date), paid_date=COALESCE($6::date, paid_date, ${TODAY_IST_SQL}), status=$7, updated_at=NOW()
       WHERE id=$8 AND institute_id=$9`,
      [paidAmount, body.payment_method || before.payment_method, receipt,
        has(body, 'remarks') ? (body.remarks || null) : before.remarks,
        dueDate, paidDate, status, req.params.id, instId]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const { rows } = await query('SELECT * FROM fee_payments WHERE id=$1', [req.params.id]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'update_payment', entityType: 'fee_payment', entityId: req.params.id, oldValues: pickPayment(before), newValues: pickPayment(rows[0]), req });
  res.json({ success: true, data: { payment: rows[0] } });
}));

// DELETE /api/fees/payments/:id — delete a payment
router.delete('/payments/:id', authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const existing = await query('SELECT * FROM fee_payments WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  if (!existing.rows[0]) throw new AppError('Fee payment not found', 404);

  await query('DELETE FROM fee_payments WHERE id=$1 AND institute_id=$2', [req.params.id, instId]);
  await logAudit({ instituteId: instId, userId: req.user.id, action: 'delete_payment', entityType: 'fee_payment', entityId: req.params.id, oldValues: pickPayment(existing.rows[0]), req });
  res.json({ success: true, message: 'Fee payment deleted' });
}));

// GET /api/fees/student/:studentId — student fee overview (dues & payments)
router.get('/student/:studentId', authorize(...LEDGER_ROLES), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { studentId } = req.params;

  const student = await query(
    `SELECT s.*, c.name AS class_name, c.section AS class_section FROM students s
     LEFT JOIN classes c ON s.class_id = c.id
     WHERE s.id=$1 AND s.institute_id=$2`,
    [studentId, instId]
  );
  if (!student.rows[0]) throw new AppError('Student not found', 404);
  if ((req.user.role === 'student' && student.rows[0].user_id !== req.user.id) ||
      (req.user.role === 'parent' && student.rows[0].parent_id !== req.user.id)) {
    throw new AppError('Access denied', 403);
  }

  const dues = await query(
    `SELECT fs.*, ay.name AS academic_year,
       d.amount_due, d.year_total, d.total_paid, d.pending_amount,
       ${money('GREATEST(d.year_total - d.total_paid, 0)')} AS max_payable
     FROM (${feeDuesSql({ inst: '$2', studentWhere: 's.id = $1' })}) d
     JOIN fee_structures fs ON fs.id = d.fee_structure_id
     LEFT JOIN academic_years ay ON ay.id = fs.academic_year_id
     ORDER BY fs.fee_type, fs.name`,
    [studentId, instId]
  );

  const payments = await query(
    `SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM}
     WHERE fp.student_id = $1 AND fp.institute_id = $2
     ORDER BY fp.paid_date DESC NULLS LAST, fp.created_at DESC`,
    [studentId, instId]
  );

  const sum = (key) => roundMoney(dues.rows.reduce((s, d) => s + (Number(d[key]) || 0), 0));
  const totalDue = sum('pending_amount');
  const totalPaid = sum('total_paid');

  res.json({
    success: true,
    data: {
      student: student.rows[0],
      feeBreakdown: dues.rows,
      payments: payments.rows,
      summary: { totalDue, totalPaid, totalFee: sum('amount_due'), yearTotal: sum('year_total') },
    },
  });
}));

// GET /api/fees/defaulters — list students with pending fees (due so far, current academic year)
router.get('/defaulters', authorize('institute_admin', 'super_admin', 'accountant'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  const { class_id } = req.query;
  const params = [instId];

  let studentWhere = "s.status = 'active'";
  if (class_id) { params.push(class_id); studentWhere += ` AND s.class_id = $${params.length}`; }

  const { rows } = await query(
    `SELECT s.id, s.name, s.roll_number, s.phone, s.parent_name, s.parent_phone,
       c.name AS class_name, c.section,
       ${money('SUM(d.amount_due)')} AS total_fee,
       ${money('SUM(d.total_paid)')} AS total_paid,
       ${money('SUM(d.pending_amount)')} AS pending_amount
     FROM (${feeDuesSql({ inst: '$1', studentWhere })}) d
     JOIN students s ON s.id = d.student_id
     LEFT JOIN classes c ON s.class_id = c.id
     GROUP BY s.id, s.name, s.roll_number, s.phone, s.parent_name, s.parent_phone, c.name, c.section
     HAVING SUM(d.pending_amount) > ${EPS}
     ORDER BY pending_amount DESC, s.name`,
    params
  );
  res.json({ success: true, data: { defaulters: rows } });
}));

export default router;
