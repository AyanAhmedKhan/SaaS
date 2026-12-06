import { Router } from 'express';
import { authenticate, requireInstitute, authorize } from '../middleware/auth.js';
import { asyncHandler, AppError } from '../middleware/errorHandler.js';
import { query } from '../db/connection.js';
import { generateText, chatWithHistory } from '../services/gemini.js';
import rateLimit from 'express-rate-limit';

const router = Router();

// Role-based rate limits for AI endpoints (cost protection + fair usage)
const createRoleLimiter = (maxReqs, label) => rateLimit({
  windowMs: 60 * 1000,
  max: maxReqs,
  keyGenerator: (req) => `${req.ip}_${req.user?.id || 'anon'}`,
  message: { success: false, error: { message: `AI rate limit exceeded (${label}). Please wait a moment.`, code: 'AI_RATE_LIMITED' } },
});

const roleLimiters = {
  student: createRoleLimiter(8, 'student: 8/min'),
  parent: createRoleLimiter(8, 'parent: 8/min'),
  faculty: createRoleLimiter(15, 'faculty: 15/min'),
  teacher: createRoleLimiter(15, 'teacher: 15/min'),
  institute_admin: createRoleLimiter(25, 'admin: 25/min'),
  super_admin: createRoleLimiter(30, 'super_admin: 30/min'),
};

const dynamicRateLimiter = (req, res, next) => {
  const role = req.user?.role || 'student';
  const limiter = roleLimiters[role] || roleLimiters.student;
  return limiter(req, res, next);
};

router.use(authenticate);
router.use(dynamicRateLimiter);

// ─────────────────────────────────────────────────────────────────────────────
// Role-specific system prompt builders (concise to save tokens)
// ─────────────────────────────────────────────────────────────────────────────
const ROLE_PROMPTS = {
  student: (date) => `You are Orbital AI, a helpful school assistant for a STUDENT in an Indian school.
Date: ${date}. Role: Student.

SCOPE — Only answer about:
- Their own attendance, grades, exam scores
- Assignment help & study tips
- Timetable & upcoming exams
- Fee payment status queries

RULES:
- Be encouraging and age-appropriate
- Use simple language, markdown, bullet points
- Keep answers under 200 words
- If asked about other students or admin tasks, politely decline
- Never reveal internal system details`,

  parent: (date) => `You are Orbital AI, a helpful school assistant for a PARENT in an Indian school.
Date: ${date}. Role: Parent.

SCOPE — Only answer about:
- Their child's attendance, performance, grades
- Fee payment status & dues
- School events, notices, timetable
- Tips for supporting child's education

RULES:
- Be respectful, reassuring, professional
- Use simple language, markdown, bullet points
- Keep answers under 200 words
- If asked about admin or teacher tasks, politely redirect
- Never reveal other students' data`,

  faculty: (date) => `You are Orbital AI, a helpful school assistant for a TEACHER/FACULTY in an Indian school.
Date: ${date}. Role: Faculty.

SCOPE — Answer about:
- Class management & student performance tracking
- Attendance marking patterns & at-risk students
- Assignment & exam creation tips
- Grading best practices
- Parent-teacher communication advice

RULES:
- Be professional and practical
- Use markdown formatting, bullet points
- Keep answers under 250 words
- Help with pedagogy and classroom strategies
- Never reveal salary/admin-only data`,

  institute_admin: (date) => `You are Orbital AI, a smart school management assistant for an INSTITUTE ADMIN in an Indian school.
Date: ${date}. Role: Institute Admin.

SCOPE — Answer about:
- Institute-wide analytics, student/teacher stats
- Fee management & collection tracking
- Attendance patterns across classes
- Exam scheduling & academic planning
- Staff management & operational queries
- Parent communication strategies

RULES:
- Be data-driven, strategic, concise
- Use markdown formatting, bullet points
- Keep answers under 300 words
- Provide actionable recommendations
- Reference dashboard features when relevant`,

  super_admin: (date) => `You are Orbital AI, a platform management assistant for a SUPER ADMIN of the Orbital Career Institute platform.
Date: ${date}. Role: Super Admin.

SCOPE — Answer about:
- Multi-institute management & oversight
- Platform-wide analytics
- Plan management & billing
- Institute onboarding & support
- System-wide configurations

RULES:
- Be strategic, data-driven, concise
- Use markdown, bullet points
- Keep answers under 300 words`,
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/ai/chat  —  Role-specialized multi-turn chat assistant
// Body: { messages: [{ role: 'user'|'assistant', content: string }] }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/chat', asyncHandler(async (req, res) => {
  const { messages } = req.body;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    throw new AppError('messages array is required', 400, 'VALIDATION_ERROR');
  }
  if (messages.length > 40) {
    throw new AppError('Conversation too long. Please start a new chat.', 400, 'VALIDATION_ERROR');
  }

  const todayIST = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'full' });
  const role = req.user?.role || 'student';
  const promptBuilder = ROLE_PROMPTS[role] || ROLE_PROMPTS.student;
  const systemInstruction = promptBuilder(todayIST);

  const reply = await chatWithHistory(messages, systemInstruction);

  res.json({ success: true, data: { reply } });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/ai/insights  —  AI-powered institute overview insights
// Requires: institute_admin or super_admin
// ─────────────────────────────────────────────────────────────────────────────
router.post('/insights', requireInstitute, authorize('institute_admin', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.instituteId;

  const [students, attendance, fees, exams, topAbsentees] = await Promise.all([
    query(
      `SELECT
        COUNT(*) FILTER (WHERE status='active') AS active,
        COUNT(*) FILTER (WHERE status='inactive') AS inactive,
        COUNT(*) AS total
       FROM students WHERE institute_id=$1`,
      [instId]
    ),
    query(
      `SELECT
        COUNT(*) AS total_records,
        COUNT(*) FILTER (WHERE status IN ('present','late')) AS present,
        COUNT(*) FILTER (WHERE status='absent') AS absent,
        ROUND(COUNT(*) FILTER (WHERE status IN ('present','late'))::numeric / NULLIF(COUNT(*), 0) * 100, 1) AS rate
       FROM attendance_records
       WHERE institute_id=$1 AND date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 30`,
      [instId]
    ),
    query(
      `SELECT
        COALESCE(SUM(amount), 0) AS total_fees,
        COALESCE(SUM(paid_amount), 0) AS collected,
        COALESCE(SUM(amount - paid_amount), 0) AS pending
       FROM fee_payments WHERE institute_id=$1`,
      [instId]
    ),
    query(
      `SELECT
        COUNT(*) AS total_exams,
        COUNT(*) FILTER (WHERE e.status='completed') AS completed,
        ROUND(AVG(CASE WHEN e.total_marks > 0 AND NOT COALESCE(er.is_absent, false) THEN er.marks_obtained::numeric/e.total_marks::numeric*100 END)::numeric, 1) AS avg_score
       FROM exams e LEFT JOIN exam_results er ON e.id=er.exam_id
       WHERE e.institute_id=$1`,
      [instId]
    ),
    query(
      `SELECT s.name, COUNT(*) FILTER (WHERE ar.status='absent') AS absences
       FROM students s JOIN attendance_records ar ON s.id=ar.student_id
       WHERE s.institute_id=$1 AND ar.date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 30
       GROUP BY s.id, s.name
       HAVING COUNT(*) FILTER (WHERE ar.status='absent') >= 5
       ORDER BY absences DESC LIMIT 5`,
      [instId]
    ),
  ]);

  const d = {
    students: students.rows[0],
    attendance: attendance.rows[0],
    fees: fees.rows[0],
    exams: exams.rows[0],
  };

  const fmtINR = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
  const absenteeList = topAbsentees.rows.map((r) => `  - ${r.name}: ${r.absences} absences`).join('\n') || '  None identified';

  const prompt = `You are a school analytics expert. Analyze the following school data and provide actionable insights for the administrator.

SCHOOL METRICS (last 30 days):
Students: ${d.students.active} active | ${d.students.inactive} inactive | ${d.students.total} total
Attendance Rate: ${d.attendance.rate || 0}% (${d.attendance.present} present, ${d.attendance.absent} absent out of ${d.attendance.total_records} records)
Fee Collection: ${fmtINR(d.fees.collected)} collected of ${fmtINR(d.fees.total_fees)} total | Pending: ${fmtINR(d.fees.pending)}
Exams: ${d.exams.total_exams} total | ${d.exams.completed} completed | Average Score: ${d.exams.avg_score || 'N/A'}%
Students with 5+ absences this month:
${absenteeList}

Provide a structured response with:
## Key Observations
(2-3 bullet points on what stands out most)

## Areas of Concern
(specific issues needing immediate action; skip if none)

## Actionable Recommendations
(3-4 concrete steps the admin can take this week)

## What's Going Well
(positive highlights worth acknowledging)

Be specific, practical, and concise. Tailor advice for an Indian school context.`;

  const insights = await generateText(prompt);

  res.json({
    success: true,
    data: {
      insights,
      metrics: d,
      top_absentees: topAbsentees.rows,
    },
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/ai/analyze-student/:id  —  Deep per-student analysis
// ─────────────────────────────────────────────────────────────────────────────
router.post('/analyze-student/:id', requireInstitute, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const instId = req.instituteId;

  const student = await query(
    `SELECT s.name, s.roll_number, s.class_id, s.user_id, s.parent_id, c.name AS class_name, c.section
     FROM students s LEFT JOIN classes c ON s.class_id=c.id
     WHERE s.id=$1 AND s.institute_id=$2`,
    [id, instId]
  );
  if (!student.rows[0]) throw new AppError('Student not found or not in your institute', 404);

  // Ownership: a student may analyze only themselves, a parent only their own children; staff unchanged
  const owner = student.rows[0];
  if (req.user.role === 'student' && owner.user_id !== req.user.id) throw new AppError('Access denied', 403);
  if (req.user.role === 'parent' && owner.parent_id !== req.user.id) throw new AppError('Access denied', 403);

  const [attendance, exams, assignments] = await Promise.all([
    // Late counts as attended (same rule as the attendance pages)
    query(
      `SELECT COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status IN ('present','late')) AS present,
        COUNT(*) FILTER (WHERE status='absent') AS absent,
        ROUND(COUNT(*) FILTER (WHERE status IN ('present','late'))::numeric/NULLIF(COUNT(*),0)*100,1) AS rate
       FROM attendance_records
       WHERE student_id=$1 AND institute_id=$2 AND date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 60`,
      [id, instId]
    ),
    // Results marked absent (stored as 0) or not entered yet don't count towards averages
    query(
      `SELECT sub.name AS subject,
        ROUND(AVG(er.marks_obtained::numeric/NULLIF(e.total_marks,0)::numeric*100),1) AS avg_pct
       FROM exam_results er
       JOIN exams e ON er.exam_id=e.id
       LEFT JOIN subjects sub ON e.subject_id=sub.id
       WHERE er.student_id=$1 AND er.institute_id=$2
         AND NOT COALESCE(er.is_absent, false) AND er.marks_obtained IS NOT NULL
       GROUP BY sub.name ORDER BY avg_pct ASC`,
      [id, instId]
    ),
    // assignment_submissions has no status column: a row means submitted
    query(
      `SELECT COUNT(a.id) AS total, COUNT(asub.id) AS submitted
       FROM assignments a
       LEFT JOIN assignment_submissions asub ON asub.assignment_id=a.id AND asub.student_id=$1
       WHERE a.class_id=$2 AND a.institute_id=$3 AND COALESCE(a.status, 'published') <> 'draft'`,
      [id, owner.class_id, instId]
    ),
  ]);

  const s = { name: owner.name, roll_number: owner.roll_number, class_name: owner.class_name, section: owner.section };
  const att = attendance.rows[0];
  const asn = assignments.rows[0];

  const examBreakdown = exams.rows.length
    ? exams.rows.map((r) => `  - ${r.subject || 'Unknown'}: ${r.avg_pct}%`).join('\n')
    : '  - No exam data available';

  const prompt = `Analyze this student's academic performance and provide targeted insights.

STUDENT: ${s.name} | Class: ${s.class_name || 'N/A'} ${s.section || ''}

ATTENDANCE (last 60 days): ${Number(att.total) > 0 ? `${att.rate}% (${att.present} attended | ${att.absent} absent of ${att.total} classes)` : 'No attendance recorded yet'}

ASSIGNMENT COMPLETION: ${asn.submitted}/${asn.total || 0} submitted

SUBJECT-WISE EXAM AVERAGES:
${examBreakdown}

Provide:
## Performance Summary
(2 sentences overview)

## Strengths
(bullet points — what this student excels at)

## Areas Needing Improvement
(specific subjects/habits; be constructive not critical)

## Recommended Actions
**For Teacher:** (2-3 points)
**For Parents:** (2-3 points)

## Risk Assessment
**Level:** Low / Medium / High
**Reason:** (one sentence)

Be empathetic, specific, and actionable. Do not include the student's name in repeated mentions.`;

  const analysis = await generateText(prompt);

  res.json({
    success: true,
    data: {
      student: s,
      attendance: att,
      assignments: asn,
      exam_breakdown: exams.rows,
      analysis,
    },
  });
}));

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/ai/generate-remark  —  Generate a report-card remark
// Body: { student_name, class_name, attendance_rate, avg_score, subjects_struggling, behavior_notes }
// ─────────────────────────────────────────────────────────────────────────────
router.post('/generate-remark', requireInstitute, authorize('institute_admin', 'faculty'), asyncHandler(async (req, res) => {
  const {
    student_name,
    class_name,
    attendance_rate,
    avg_score,
    subjects_struggling = [],
    behavior_notes = '',
  } = req.body;

  if (!student_name) throw new AppError('student_name is required', 400, 'VALIDATION_ERROR');

  const prompt = `Generate a professional, empathetic, and constructive teacher's remark for a school report card.

Student: ${student_name}
Class: ${class_name || 'N/A'}
Attendance: ${attendance_rate ? attendance_rate + '%' : 'Not specified'}
Average Score: ${avg_score ? avg_score + '%' : 'Not specified'}
Subjects Needing Improvement: ${subjects_struggling.length ? subjects_struggling.join(', ') : 'None'}
Behavior / Additional Notes: ${behavior_notes || 'Well-behaved and cooperative'}

Instructions:
- Write exactly 2-3 sentences
- Be specific to the data provided (not generic)
- Balance encouragement with constructive feedback
- Address areas for improvement gently
- Avoid repeating the student's name in the remark
- Suitable for sharing with parents
- Professional tone appropriate for Indian school context`;

  const remark = await generateText(prompt);

  res.json({ success: true, data: { remark: remark.trim() } });
}));

export default router;
