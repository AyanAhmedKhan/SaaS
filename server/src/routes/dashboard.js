import { Router } from 'express';
import { query } from '../db/connection.js';
import { authenticate, authorize, requireInstitute } from '../middleware/auth.js';
import { AppError, asyncHandler } from '../middleware/errorHandler.js';

const router = Router();
router.use(authenticate, requireInstitute);

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ── Admin / Institute-Admin dashboard ──
router.get('/stats', authorize('super_admin', 'institute_admin'), asyncHandler(async (req, res) => {
  const instId = req.user.role === 'super_admin' ? req.query.institute_id : req.instituteId;
  if (!instId) throw new AppError('institute_id required', 400);

  const [students, teachers, parents, attendance, fees, notices] = await Promise.all([
    query("SELECT COUNT(*) AS c FROM students WHERE institute_id=$1 AND status='active'", [instId]),
    query("SELECT COUNT(*) AS c FROM teachers WHERE institute_id=$1 AND status='active'", [instId]),
    query("SELECT COUNT(*) AS c FROM users WHERE institute_id=$1 AND role='parent' AND is_active=true", [instId]),
    // Late counts as attended (one rule everywhere)
    query(`SELECT ROUND(COUNT(*) FILTER (WHERE status IN ('present','late'))::NUMERIC*100/NULLIF(COUNT(*),0),1) AS avg
           FROM attendance_records WHERE institute_id=$1`, [instId]),
    // Pending = what every active student owes so far on each fee that applies to them
    // (recurring fees count the periods started; current academic year only). Shared SQL lives in fees.js.
    (async () => {
      const { feeDuesSql, money } = await import('./fees.js');
      return query(`SELECT ${money('COALESCE(SUM(d.pending_amount), 0)')} AS pending FROM (${feeDuesSql({ inst: '$1' })}) d`, [instId]);
    })(),
    query("SELECT COUNT(*) AS c FROM notices WHERE institute_id=$1 AND (created_at AT TIME ZONE 'Asia/Kolkata')::date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date", [instId]),
  ]);

  // Monthly attendance trend
  const monthlyAtt = await query(
    `SELECT EXTRACT(MONTH FROM date::date)::int AS m,
       ROUND(COUNT(*) FILTER (WHERE status IN ('present','late'))::NUMERIC*100/NULLIF(COUNT(*),0),0) AS att
     FROM attendance_records WHERE institute_id=$1
     GROUP BY EXTRACT(MONTH FROM date::date) ORDER BY m`,
    [instId]
  );
  const attendanceData = monthlyAtt.rows.map(r => ({ month: MONTH_NAMES[r.m - 1], attendance: parseFloat(r.att) }));

  // Performance by subject
  const perf = await query(
    `SELECT sub.name AS subject, ROUND(AVG(er.marks_obtained::NUMERIC/NULLIF(e.total_marks,0)*100)::numeric,0) AS score
     FROM exam_results er
     JOIN exams e ON er.exam_id=e.id
     JOIN subjects sub ON e.subject_id=sub.id
     WHERE er.institute_id=$1 AND NOT COALESCE(er.is_absent, false) AND er.marks_obtained IS NOT NULL
     GROUP BY sub.name ORDER BY sub.name`,
    [instId]
  );
  const performanceData = perf.rows.map(r => ({ subject: r.subject, score: parseFloat(r.score) }));

  // Recent students
  const recentStudents = await query(
    `SELECT s.*, c.name AS class_name, c.section FROM students s
     LEFT JOIN classes c ON s.class_id=c.id
     WHERE s.institute_id=$1 ORDER BY s.created_at DESC LIMIT 5`, [instId]
  );

  // Recent notices
  const recentNotices = await query(
    'SELECT * FROM notices WHERE institute_id=$1 AND COALESCE(is_published, true) AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at DESC LIMIT 4', [instId]
  );

  // Class overview
  const classOverview = await query(
    `SELECT c.id, c.name, c.section,
       COUNT(DISTINCT s.id) AS student_count,
       t.name AS class_teacher_name
     FROM classes c
     LEFT JOIN students s ON s.class_id=c.id AND s.status='active'
     LEFT JOIN teachers t ON c.class_teacher_id=t.id
     WHERE c.institute_id=$1
     GROUP BY c.id, c.name, c.section, t.name
     ORDER BY c.name, c.section`, [instId]
  );

  res.json({
    success: true,
    data: {
      stats: {
        totalStudents: parseInt(students.rows[0].c),
        totalTeachers: parseInt(teachers.rows[0].c),
        totalParents: parseInt(parents.rows[0].c),
        averageAttendance: parseFloat(attendance.rows[0].avg) || 0,
        pendingFees: parseFloat(fees.rows[0].pending) || 0,
        upcomingEvents: parseInt(notices.rows[0].c),
      },
      attendanceData,
      performanceData,
      recentStudents: recentStudents.rows,
      recentNotices: recentNotices.rows,
      classOverview: classOverview.rows,
    },
  });
}));

// ── Teacher dashboard ──
router.get('/teacher', authorize('faculty', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.instituteId;
  const teacherRes = await query('SELECT id FROM teachers WHERE user_id=$1 AND institute_id=$2', [req.user.id, instId]);
  if (!teacherRes.rows[0]) throw new AppError('Teacher profile not found', 404);
  const tid = teacherRes.rows[0].id;

  // Published (not draft/closed) assignments due from today (IST) in this teacher's classes/subjects
  const activeAssignmentsWhere = `a.institute_id=$2 AND COALESCE(a.status, 'published') = 'published'
       AND a.due_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
       AND (a.teacher_id=$1 OR EXISTS (
         SELECT 1 FROM teacher_assignments ta
         WHERE ta.teacher_id=$1 AND ta.class_id=a.class_id AND (a.subject_id=ta.subject_id OR a.subject_id IS NULL)))`;

  const [assignedClasses, todayAttendance, upcomingAssignments, activeAssignmentCount, recentNotices] = await Promise.all([
    // One row per class + subject the teacher is assigned to
    query(
      `SELECT ta.class_id, ta.subject_id, c.name AS class_name, c.section, sub.name AS subject_name,
         (BOOL_OR(COALESCE(ta.is_class_teacher, false)) OR COALESCE(c.class_teacher_id = $1, false)) AS is_class_teacher,
         COUNT(DISTINCT s.id) AS student_count
       FROM teacher_assignments ta
       JOIN classes c ON ta.class_id=c.id
       LEFT JOIN subjects sub ON ta.subject_id=sub.id
       LEFT JOIN students s ON s.class_id=c.id AND s.status='active'
       WHERE ta.teacher_id=$1 AND ta.institute_id=$2
       GROUP BY ta.class_id, ta.subject_id, c.name, c.section, sub.name, c.class_teacher_id
       ORDER BY c.name, c.section, sub.name`,
      [tid, instId]
    ),
    // Today's (IST) attendance per class + subject, whoever marked it, so each row matches its own register
    query(
      `SELECT ar.class_id, ar.subject_id, c.name AS class_name,
         COUNT(*) FILTER (WHERE ar.status IN ('present','late')) AS present,
         COUNT(*) FILTER (WHERE ar.status='absent') AS absent,
         COUNT(*) AS total
       FROM attendance_records ar JOIN classes c ON ar.class_id=c.id
       WHERE ar.date=(NOW() AT TIME ZONE 'Asia/Kolkata')::date AND ar.institute_id=$2
         AND ar.class_id IN (SELECT class_id FROM teacher_assignments WHERE teacher_id=$1)
       GROUP BY ar.class_id, ar.subject_id, c.name`,
      [tid, instId]
    ),
    query(
      `SELECT a.*, c.name AS class_name, c.section, sub.name AS subject_name FROM assignments a
       LEFT JOIN classes c ON a.class_id=c.id
       LEFT JOIN subjects sub ON a.subject_id=sub.id
       WHERE ${activeAssignmentsWhere}
       ORDER BY a.due_date LIMIT 20`,
      [tid, instId]
    ),
    query(`SELECT COUNT(*)::int AS c FROM assignments a WHERE ${activeAssignmentsWhere}`, [tid, instId]),
    query("SELECT * FROM notices WHERE institute_id=$1 AND (target_roles IS NULL OR 'faculty' = ANY(target_roles)) AND COALESCE(is_published, true) AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at DESC LIMIT 4", [instId]),
  ]);

  res.json({
    success: true,
    data: {
      assignedClasses: assignedClasses.rows,
      todayAttendance: todayAttendance.rows,
      upcomingAssignments: upcomingAssignments.rows,
      activeAssignmentCount: activeAssignmentCount.rows[0]?.c || 0,
      recentNotices: recentNotices.rows,
    },
  });
}));

// ── Student dashboard ──
router.get('/student', authorize('student', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.instituteId;
  const stuRes = await query(
    `SELECT s.*, c.name AS class_name, c.section AS class_section, ay.name AS academic_year_name
     FROM students s
     LEFT JOIN classes c ON s.class_id = c.id
     LEFT JOIN academic_years ay ON s.academic_year_id = ay.id
     WHERE s.user_id=$1 AND s.institute_id=$2`,
    [req.user.id, instId]
  );
  if (!stuRes.rows[0]) throw new AppError('Student profile not found', 404);
  const student = stuRes.rows[0];

  const [attendance, recentExams, upcomingAssignments, remarks, notices] = await Promise.all([
    // Counts are per class period. present = attended (present + late), percentage = attended / total
    query(
      `SELECT COUNT(*) AS total,
         COUNT(*) FILTER (WHERE status IN ('present','late')) AS present,
         COUNT(*) FILTER (WHERE status='late') AS late,
         COUNT(*) FILTER (WHERE status='absent') AS absent,
         ROUND(COUNT(*) FILTER (WHERE status IN ('present','late'))::NUMERIC/NULLIF(COUNT(*),0)*100,1) AS percentage
       FROM attendance_records WHERE student_id=$1 AND institute_id=$2`,
      [student.id, instId]
    ),
    // Newest first; results marked absent (stored as 0) or not entered yet are left out
    query(
      `SELECT er.*, e.name AS exam_name, sub.name AS subject_name, e.total_marks, e.total_marks AS max_marks, e.exam_date
       FROM exam_results er
       JOIN exams e ON er.exam_id=e.id
       LEFT JOIN subjects sub ON e.subject_id=sub.id
       WHERE er.student_id=$1 AND er.institute_id=$2
         AND NOT COALESCE(er.is_absent, false) AND er.marks_obtained IS NOT NULL
       ORDER BY e.exam_date DESC NULLS LAST, er.created_at DESC LIMIT 10`,
      [student.id, instId]
    ),
    query(
      `SELECT a.*, sub.name AS subject_name,
         CASE WHEN asub.id IS NOT NULL THEN 'submitted' ELSE 'pending' END AS submission_status, asub.submitted_at
       FROM assignments a
       LEFT JOIN subjects sub ON a.subject_id=sub.id
       LEFT JOIN assignment_submissions asub ON asub.assignment_id=a.id AND asub.student_id=$1
       WHERE a.class_id=$2 AND a.institute_id=$3 AND COALESCE(a.status, 'published') <> 'draft' AND a.due_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 7
       ORDER BY a.due_date LIMIT 10`,
      [student.id, student.class_id, instId]
    ),
    query(
      `SELECT tr.*, COALESCE(u.name, t.name) AS teacher_name FROM teacher_remarks tr
       LEFT JOIN teachers t ON t.id = tr.teacher_id
       LEFT JOIN users u ON u.id = t.user_id
       WHERE tr.student_id=$1 AND tr.institute_id=$2 ORDER BY tr.created_at DESC LIMIT 5`,
      [student.id, instId]
    ),
    query("SELECT * FROM notices WHERE institute_id=$1 AND (target_roles IS NULL OR 'student' = ANY(target_roles)) AND COALESCE(is_published, true) AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at DESC LIMIT 5", [instId]),
  ]);

  res.json({
    success: true,
    data: {
      student,
      attendanceSummary: attendance.rows[0],
      recentExams: recentExams.rows,
      upcomingAssignments: upcomingAssignments.rows,
      recentRemarks: remarks.rows,
      notices: notices.rows,
    },
  });
}));

// ── Parent dashboard ──
router.get('/parent', authorize('parent', 'super_admin'), asyncHandler(async (req, res) => {
  const instId = req.instituteId;
  const children = await query(
    `SELECT s.*, c.name AS class_name, c.section FROM students s
     LEFT JOIN classes c ON s.class_id=c.id
     WHERE s.parent_id=$1 AND s.institute_id=$2 AND s.status='active'`,
    [req.user.id, instId]
  );

  const childData = [];
  for (const child of children.rows) {
    const [att, exams, remarks, assignments, fees, upcomingExams] = await Promise.all([
      // Attendance summary — per class period; present = attended (present + late), pct = attended / total
      query(
        `SELECT COUNT(*) AS total,
           COUNT(*) FILTER (WHERE status IN ('present','late')) AS present,
           COUNT(*) FILTER (WHERE status='late') AS late,
           COUNT(*) FILTER (WHERE status='absent') AS absent,
           ROUND(COUNT(*) FILTER (WHERE status IN ('present','late'))::NUMERIC/NULLIF(COUNT(*),0)*100,1) AS pct
         FROM attendance_records WHERE student_id=$1 AND institute_id=$2`, [child.id, instId]),
      // Recent exam results (newest first; absent / not-yet-entered results left out of averages)
      query(
        `SELECT er.marks_obtained, e.total_marks AS max_marks, e.name AS exam_name, sub.name AS subject_name, e.exam_date
         FROM exam_results er JOIN exams e ON er.exam_id=e.id LEFT JOIN subjects sub ON e.subject_id=sub.id
         WHERE er.student_id=$1 AND er.institute_id=$2
           AND NOT COALESCE(er.is_absent, false) AND er.marks_obtained IS NOT NULL
         ORDER BY e.exam_date DESC NULLS LAST, er.created_at DESC LIMIT 5`, [child.id, instId]),
      // Recent teacher remarks the teacher marked visible to parents
      query(
        `SELECT tr.*, COALESCE(u.name, t.name) AS teacher_name FROM teacher_remarks tr
         LEFT JOIN teachers t ON tr.teacher_id=t.id
         LEFT JOIN users u ON t.user_id=u.id
         WHERE tr.student_id=$1 AND tr.institute_id=$2 AND COALESCE(tr.is_visible_to_parent, true)
         ORDER BY tr.created_at DESC LIMIT 3`, [child.id, instId]),
      // Assignments with submission status (latest 8 for the list; the window counts cover all of them)
      query(
        `SELECT a.id, a.title, a.due_date, sub.name AS subject_name,
           CASE WHEN asub.id IS NOT NULL THEN 'submitted' ELSE 'pending' END AS status,
           asub.submitted_at, asub.marks_obtained, a.total_marks, a.total_marks AS max_marks,
           COUNT(*) OVER () AS total_count,
           COUNT(*) FILTER (WHERE asub.id IS NULL) OVER () AS pending_count
         FROM assignments a
         LEFT JOIN subjects sub ON a.subject_id=sub.id
         LEFT JOIN assignment_submissions asub ON asub.assignment_id=a.id AND asub.student_id=$1
         WHERE a.class_id=$2 AND a.institute_id=$3 AND COALESCE(a.status, 'published') <> 'draft' AND a.due_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 30
         ORDER BY a.due_date DESC LIMIT 8`,
        [child.id, child.class_id, instId]),
      // Fee payment summary (same dues rules as the Fees page; shared SQL lives in fees.js)
      (async () => {
        const { feeDuesSql, money } = await import('./fees.js');
        return query(
          `SELECT
             COUNT(*) AS total_fees,
             COUNT(*) FILTER (WHERE d.pending_amount <= 0) AS paid_count,
             ${money('COALESCE(SUM(d.total_paid), 0)')} AS total_paid,
             ${money('COALESCE(SUM(d.pending_amount), 0)')} AS pending_amount
           FROM (${feeDuesSql({ inst: '$2', studentWhere: 's.id = $1' })}) d`,
          [child.id, instId]);
      })(),
      // Upcoming exams
      query(
        `SELECT e.id, e.name, e.exam_date, sub.name AS subject_name, e.syllabus_topics
         FROM exams e
         LEFT JOIN subjects sub ON e.subject_id=sub.id
         WHERE e.class_id=$1 AND e.institute_id=$2 AND e.exam_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
         ORDER BY e.exam_date LIMIT 5`,
        [child.class_id, instId])
    ]);
    
    childData.push({
      student: child,
      attendance: att.rows[0],
      recentExams: exams.rows,
      recentRemarks: remarks.rows,
      assignments: assignments.rows,
      assignmentCounts: {
        total: Number(assignments.rows[0]?.total_count) || 0,
        pending: Number(assignments.rows[0]?.pending_count) || 0,
      },
      feeSummary: fees.rows[0] || { total_fees: 0, paid_count: 0, total_paid: 0, pending_amount: 0 },
      upcomingExams: upcomingExams.rows,
    });
  }

  // Notices for parents
  const notices = await query(
    "SELECT * FROM notices WHERE institute_id=$1 AND (target_roles IS NULL OR 'parent' = ANY(target_roles)) AND COALESCE(is_published, true) AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at DESC LIMIT 5",
    [instId]
  );

  // Upcoming school events/holidays
  const events = await query(
    `SELECT id, institute_id, date AS holiday_date, name, description, holiday_type, created_by, created_at, updated_at FROM holidays WHERE institute_id=$1 AND date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date ORDER BY date LIMIT 5`,
    [instId]
  );

  res.json({ 
    success: true, 
    data: { 
      children: childData, 
      notices: notices.rows,
      upcomingEvents: events.rows
    } 
  });
}));

// ── Super Admin overview ──
router.get('/super-admin', authorize('super_admin'), asyncHandler(async (req, res) => {
  const [institutes, users, students, subscriptionStats, recentInstitutes, systemActivity, monthlyGrowth] = await Promise.all([
    // Institute status breakdown
    query("SELECT status, COUNT(*) AS c FROM institutes GROUP BY status"),
    
    // User role breakdown
    query("SELECT role, COUNT(*) AS c FROM users GROUP BY role"),
    
    // Active students count
    query("SELECT COUNT(*) AS c FROM students WHERE status='active'"),
    
    // Subscription plan distribution with revenue calculation
    query(`
      SELECT 
        i.subscription_plan,
        COUNT(*) AS institute_count,
        COALESCE(sp.monthly_price, 0) AS monthly_price,
        COALESCE(sp.annual_price, 0) AS annual_price,
        COUNT(*) * COALESCE(sp.monthly_price, 0) AS monthly_revenue
      FROM institutes i
      LEFT JOIN subscription_plans sp ON sp.slug = i.subscription_plan
      WHERE i.status = 'active'
      GROUP BY i.subscription_plan, sp.monthly_price, sp.annual_price
      ORDER BY monthly_revenue DESC
    `),
    
    // Recent institutes (last 10)
    query(`
      SELECT 
        i.id, i.name, i.code, i.city, i.status, i.subscription_plan, i.created_at,
        COUNT(DISTINCT s.id) AS student_count,
        COUNT(DISTINCT t.id) AS teacher_count
      FROM institutes i
      LEFT JOIN students s ON s.institute_id = i.id AND s.status = 'active'
      LEFT JOIN teachers t ON t.institute_id = i.id AND t.status = 'active'
      GROUP BY i.id
      ORDER BY i.created_at DESC
      LIMIT 10
    `),
    
    // System activity (last 24h)
    query(`
      SELECT 
        action,
        COUNT(*) AS count,
        MAX(created_at) AS last_occurrence
      FROM audit_logs
      WHERE created_at > NOW() - INTERVAL '24 hours'
      GROUP BY action
      ORDER BY count DESC
      LIMIT 8
    `),
    
    // Monthly institute growth (last 6 months)
    query(`
      SELECT 
        TO_CHAR(DATE_TRUNC('month', created_at), 'Mon') AS month,
        EXTRACT(MONTH FROM created_at) AS month_num,
        COUNT(*) AS new_institutes
      FROM institutes
      WHERE created_at > NOW() - INTERVAL '6 months'
      GROUP BY DATE_TRUNC('month', created_at), EXTRACT(MONTH FROM created_at)
      ORDER BY DATE_TRUNC('month', created_at)
    `)
  ]);

  // Calculate total metrics
  const totalActiveInstitutes = institutes.rows.find(r => r.status === 'active')?.c || 0;
  const totalMRR = subscriptionStats.rows.reduce((sum, r) => sum + parseFloat(r.monthly_revenue || 0), 0);
  const totalARR = totalMRR * 12;

  // Expiring soon (institutes created more than 11 months ago - simple logic)
  const expiringRes = await query(`
    SELECT COUNT(*) AS c FROM institutes 
    WHERE status = 'active' 
    AND created_at < NOW() - INTERVAL '11 months'
    AND created_at > NOW() - INTERVAL '12 months'
  `);

  res.json({
    success: true,
    data: {
      instituteSummary: institutes.rows,
      userSummary: users.rows,
      totalActiveStudents: parseInt(students.rows[0]?.c || 0),
      
      // New revenue metrics
      revenue: {
        mrr: totalMRR,
        arr: totalARR,
        subscriptionDistribution: subscriptionStats.rows.map(r => ({
          plan: r.subscription_plan || 'starter',
          instituteCount: parseInt(r.institute_count),
          monthlyPrice: parseFloat(r.monthly_price),
          monthlyRevenue: parseFloat(r.monthly_revenue)
        }))
      },
      
      // Recent institutes with counts
      recentInstitutes: recentInstitutes.rows.map(r => ({
        ...r,
        student_count: parseInt(r.student_count),
        teacher_count: parseInt(r.teacher_count)
      })),
      
      // System activity
      systemActivity: systemActivity.rows,
      
      // Growth metrics
      monthlyGrowth: monthlyGrowth.rows.map(r => ({
        month: r.month,
        newInstitutes: parseInt(r.new_institutes)
      })),
      
      // Alerts
      alerts: {
        expiringSoon: parseInt(expiringRes.rows[0]?.c || 0),
        suspendedInstitutes: parseInt(institutes.rows.find(r => r.status === 'suspended')?.c || 0)
      }
    },
  });
}));

export default router;
