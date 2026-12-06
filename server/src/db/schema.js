import { query } from './connection.js';

export async function createSchema() {
  try {
    // ── CORE MULTI-TENANT TABLES ──
    await query(`
      -- Institutes (tenants) 
      CREATE TABLE IF NOT EXISTS institutes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        address TEXT,
        city TEXT,
        state TEXT,
        phone TEXT,
        email TEXT,
        website TEXT,
        logo_url TEXT,
        academic_year_format TEXT DEFAULT 'april-march',

        modules_enabled JSONB DEFAULT '{"attendance":true,"assignments":true,"fees":true,"exams":true,"syllabus":true,"timetable":true,"notices":true,"reports":true,"ai_insight":true}',
        ai_insight_enabled BOOLEAN DEFAULT true,
        status TEXT DEFAULT 'active' CHECK(status IN ('active','suspended','archived')),
        subscription_plan TEXT DEFAULT 'starter',
        max_students INTEGER DEFAULT 500,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      -- Users (all roles)
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        institute_id TEXT REFERENCES institutes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('super_admin','institute_admin','faculty','student','parent','accountant')),
        avatar TEXT,
        phone TEXT,
        is_active BOOLEAN DEFAULT true,
        email_notifications BOOLEAN DEFAULT true,
        whatsapp_notifications BOOLEAN DEFAULT false,
        last_login TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(email, institute_id)
      );

      -- Academic years
      CREATE TABLE IF NOT EXISTS academic_years (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        is_current BOOLEAN DEFAULT false,
        is_archived BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      -- Classes / Batches
      CREATE TABLE IF NOT EXISTS classes (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        section TEXT NOT NULL DEFAULT 'A',
        capacity INTEGER DEFAULT 60,
        class_teacher_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(institute_id, academic_year_id, name, section)
      );

      -- Subjects
      CREATE TABLE IF NOT EXISTS subjects (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        code TEXT,
        description TEXT,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      -- Class-Subject mapping
      CREATE TABLE IF NOT EXISTS class_subjects (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
        teacher_id TEXT,
        periods_per_week INTEGER DEFAULT 5,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(class_id, subject_id)
      );

      -- Students
      CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        class_id TEXT REFERENCES classes(id),
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        roll_number TEXT NOT NULL,
        admission_date DATE,
        date_of_birth DATE,
        gender TEXT,
        address TEXT,
        phone TEXT,
        parent_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        parent_name TEXT,
        parent_email TEXT,
        parent_phone TEXT,
        blood_group TEXT,
        avatar TEXT,
        ai_plan_enabled BOOLEAN DEFAULT false,
        status TEXT DEFAULT 'active' CHECK(status IN ('active','inactive','graduated','transferred')),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(institute_id, academic_year_id, class_id, roll_number)
      );

      -- Teachers
      CREATE TABLE IF NOT EXISTS teachers (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT,
        subject_specialization TEXT,
        qualification TEXT,
        experience_years INTEGER DEFAULT 0,
        avatar TEXT,
        status TEXT DEFAULT 'active' CHECK(status IN ('active','inactive','on_leave')),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      -- Teacher-Class assignments
      CREATE TABLE IF NOT EXISTS teacher_assignments (
        id TEXT PRIMARY KEY,
        teacher_id TEXT NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        is_class_teacher BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(teacher_id, class_id, subject_id, academic_year_id)
      );

      -- Institute Role Permissions (Granular Faculty Access Control)
      CREATE TABLE IF NOT EXISTS institute_role_permissions (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('class_teacher', 'subject_teacher')),
        permissions JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(institute_id, role)
      );

      -- Subscription Plans (dynamic, managed by super admin)
      CREATE TABLE IF NOT EXISTS subscription_plans (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        tagline TEXT,
        monthly_price INTEGER DEFAULT 0,
        annual_price INTEGER DEFAULT 0,
        max_students INTEGER DEFAULT 100,
        max_teachers INTEGER DEFAULT 10,
        max_admins INTEGER DEFAULT 1,
        max_classes INTEGER DEFAULT 10,
        features JSONB DEFAULT '[]',
        is_default BOOLEAN DEFAULT false,
        is_active BOOLEAN DEFAULT true,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'students' AND column_name = 'ai_plan_enabled'
        ) THEN
          ALTER TABLE students ADD COLUMN ai_plan_enabled BOOLEAN DEFAULT false;
        END IF;
      END $$;
    `);

    // ── SAFE MIGRATION: rename legacy roles → 'faculty', allow 'accountant' ──
    // This is a no-op on fresh DBs (no rows to update, constraint already correct).
    // On upgraded DBs it migrates 'class_teacher'/'subject_teacher' → 'faculty'
    // and widens the role check so 'accountant' logins can be created.
    await query(`
      DO $$ BEGIN
        UPDATE users SET role = 'faculty' WHERE role IN ('class_teacher', 'subject_teacher');
        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
        ALTER TABLE users ADD CONSTRAINT users_role_check
          CHECK (role IN ('super_admin','institute_admin','faculty','student','parent','accountant'));
      EXCEPTION WHEN others THEN
        NULL; -- Ignore on fresh schema (constraint already correct)
      END $$;
    `);

    // Accounts whose password was set by an admin must choose their own at next login
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT false`);

    // ── DEFERRED FK CONSTRAINTS (tables referenced after creation) ──
    await query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE constraint_name = 'fk_classes_class_teacher' AND table_name = 'classes'
        ) THEN
          ALTER TABLE classes ADD CONSTRAINT fk_classes_class_teacher
            FOREIGN KEY (class_teacher_id) REFERENCES teachers(id) ON DELETE SET NULL;
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE constraint_name = 'fk_class_subjects_teacher' AND table_name = 'class_subjects'
        ) THEN
          ALTER TABLE class_subjects ADD CONSTRAINT fk_class_subjects_teacher
            FOREIGN KEY (teacher_id) REFERENCES teachers(id) ON DELETE SET NULL;
        END IF;
      END $$;
    `);

    // ── ATTENDANCE MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS attendance_records (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        class_id TEXT NOT NULL REFERENCES classes(id),
        subject_id TEXT REFERENCES subjects(id),
        date DATE NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('present','absent','late','excused')),
        marked_by TEXT REFERENCES users(id),
        remarks TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Add subject_id if table exists from an older schema version
    await query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'attendance_records' AND column_name = 'subject_id'
        ) THEN
          ALTER TABLE attendance_records ADD COLUMN subject_id TEXT REFERENCES subjects(id);
        END IF;
      END $$;
    `);

    await query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_unique
        ON attendance_records(student_id, date, COALESCE(subject_id, 'general'));
    `);

    // ── TIMETABLE MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS timetable (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        subject_id TEXT REFERENCES subjects(id),
        teacher_id TEXT REFERENCES teachers(id),
        day_of_week INTEGER NOT NULL CHECK(day_of_week BETWEEN 0 AND 6),
        period_number INTEGER NOT NULL,
        start_time TIME,
        end_time TIME,
        room TEXT,
        academic_year_id TEXT REFERENCES academic_years(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(class_id, day_of_week, period_number, academic_year_id)
      );
    `);

    // ── NOTICES MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS notices (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        date DATE,
        priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
        target_roles TEXT[] DEFAULT ARRAY['student','parent','faculty','institute_admin'],
        target_class_ids TEXT[],
        attachment_url TEXT,
        is_published BOOLEAN DEFAULT true,
        created_by TEXT REFERENCES users(id),
        expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── HOLIDAYS MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS holidays (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        date DATE NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        holiday_type TEXT NOT NULL DEFAULT 'general' CHECK(holiday_type IN ('general','national','religious','exam','custom')),
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(institute_id, date)
      );
    `);

    // ── SYLLABUS MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS syllabus (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES subjects(id),
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        unit_name TEXT NOT NULL,
        topic_name TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'not_started' CHECK(status IN ('not_started','in_progress','completed')),
        completion_percentage DOUBLE PRECISION DEFAULT 0,
        target_date DATE,
        completed_date DATE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── EXAMS & RESULTS MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS exams (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        name TEXT NOT NULL,
        exam_type TEXT NOT NULL CHECK(exam_type IN ('unit_test','mid_term','final','assignment','practical','other')),
        class_id TEXT REFERENCES classes(id),
        subject_id TEXT REFERENCES subjects(id),
        total_marks DOUBLE PRECISION NOT NULL DEFAULT 100,
        passing_marks DOUBLE PRECISION DEFAULT 33,
        weightage DOUBLE PRECISION DEFAULT 1.0,
        exam_date DATE,
        syllabus_topics TEXT,
        status TEXT DEFAULT 'scheduled' CHECK(status IN ('scheduled','ongoing','completed','cancelled')),
        created_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS exam_results (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        marks_obtained DOUBLE PRECISION,
        grade TEXT,
        rank INTEGER,
        remarks TEXT,
        is_absent BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(exam_id, student_id)
      );

      -- Grading system configuration per institute
      CREATE TABLE IF NOT EXISTS grading_systems (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        min_percentage DOUBLE PRECISION NOT NULL,
        max_percentage DOUBLE PRECISION NOT NULL,
        grade TEXT NOT NULL,
        grade_point DOUBLE PRECISION,
        is_default BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Add syllabus_topics column to exams if it doesn't exist (migration)
    await query(`
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'exams' AND column_name = 'syllabus_topics'
        ) THEN
          ALTER TABLE exams ADD COLUMN syllabus_topics TEXT;
        END IF;
      END $$;
    `);

    // ── ASSIGNMENTS & HOMEWORK MODULE ──
    await query(`
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES subjects(id),
        teacher_id TEXT NOT NULL REFERENCES teachers(id),
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        title TEXT NOT NULL,
        description TEXT,
        instructions TEXT,
        due_date TIMESTAMPTZ NOT NULL,
        total_marks DOUBLE PRECISION DEFAULT 100,
        attachment_url TEXT,
        status TEXT DEFAULT 'draft' CHECK(status IN ('draft','published','closed')),
        allow_late_submission BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS assignment_submissions (
        id TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        submission_text TEXT,
        file_url TEXT,
        submitted_at TIMESTAMPTZ DEFAULT NOW(),
        is_late BOOLEAN DEFAULT false,
        marks_obtained DOUBLE PRECISION,
        teacher_remarks TEXT,
        graded_by TEXT REFERENCES users(id),
        graded_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(assignment_id, student_id)
      );
    `);

    // ── FEES & PAYMENTS MODULE (Manual) ──
    await query(`
      CREATE TABLE IF NOT EXISTS fee_structures (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        class_id TEXT REFERENCES classes(id),
        name TEXT NOT NULL,
        amount DOUBLE PRECISION NOT NULL,
        fee_type TEXT NOT NULL CHECK(fee_type IN ('tuition','exam','lab','library','transport','hostel','admission','other')),
        frequency TEXT DEFAULT 'monthly' CHECK(frequency IN ('one_time','monthly','quarterly','half_yearly','yearly')),
        due_day INTEGER DEFAULT 10,
        due_date DATE,
        description TEXT,
        installments_allowed BOOLEAN DEFAULT false,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fee_payments (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        fee_structure_id TEXT NOT NULL REFERENCES fee_structures(id),
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        amount DOUBLE PRECISION NOT NULL,
        paid_amount DOUBLE PRECISION DEFAULT 0,
        due_date DATE NOT NULL,
        paid_date DATE,
        payment_method TEXT CHECK(payment_method IN ('cash','cheque','bank_transfer','upi','other')),
        receipt_number TEXT,
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending','partial','paid','overdue','waived')),
        remarks TEXT,
        recorded_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Update existing CHECK constraints for fee_type and payment_method (migration)
    await query(`
      DO $$ BEGIN
        ALTER TABLE fee_structures DROP CONSTRAINT IF EXISTS fee_structures_fee_type_check;
        ALTER TABLE fee_structures ADD CONSTRAINT fee_structures_fee_type_check 
          CHECK (fee_type IN ('tuition','exam','lab','library','transport','hostel','admission','other'));
        
        ALTER TABLE fee_payments DROP CONSTRAINT IF EXISTS fee_payments_payment_method_check;
        ALTER TABLE fee_payments ADD CONSTRAINT fee_payments_payment_method_check 
          CHECK (payment_method IN ('cash','cheque','bank_transfer','upi','other'));
      EXCEPTION WHEN others THEN
        NULL; -- Ignore if constraints don't exist
      END $$;
    `);

    // ── TEACHER REMARKS / FEEDBACK ──  
    await query(`
      CREATE TABLE IF NOT EXISTS teacher_remarks (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        teacher_id TEXT NOT NULL REFERENCES teachers(id),
        subject_id TEXT REFERENCES subjects(id),
        remark_type TEXT DEFAULT 'general' CHECK(remark_type IN ('general','subject','term','behavioral','appreciation')),
        content TEXT NOT NULL,
        is_visible_to_parent BOOLEAN DEFAULT true,
        academic_year_id TEXT NOT NULL REFERENCES academic_years(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── AI INSIGHT CACHE ──
    await query(`
      CREATE TABLE IF NOT EXISTS ai_insights (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK(target_type IN ('student','class','teacher','institute')),
        target_id TEXT NOT NULL,
        insight_text TEXT NOT NULL,
        generated_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '7 days'),
        model_used TEXT DEFAULT 'gemini-pro',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_insight_target 
        ON ai_insights(target_type, target_id);
    `);

    // ── AUDIT LOG ──
    await query(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        institute_id TEXT REFERENCES institutes(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id),
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT,
        old_values JSONB,
        new_values JSONB,
        ip_address TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── NOTIFICATIONS ──
    await query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        institute_id TEXT REFERENCES institutes(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        type TEXT DEFAULT 'info' CHECK(type IN ('info','warning','success','error')),
        is_read BOOLEAN DEFAULT false,
        link TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── PASSWORD RESETS ──
    await query(`
      CREATE TABLE IF NOT EXISTS password_resets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        used BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── NOTIFICATION LOG (email / whatsapp delivery tracking) ──
    await query(`
      CREATE TABLE IF NOT EXISTS notification_log (
        id TEXT PRIMARY KEY,
        institute_id TEXT REFERENCES institutes(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK(channel IN ('email','whatsapp','in_app')),
        subject TEXT,
        body TEXT NOT NULL,
        status TEXT DEFAULT 'pending' CHECK(status IN ('pending','sent','failed')),
        error_message TEXT,
        metadata JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── STUDENT PROMOTION HISTORY ──
    await query(`
      CREATE TABLE IF NOT EXISTS student_promotions (
        id TEXT PRIMARY KEY,
        institute_id TEXT NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        from_class_id TEXT REFERENCES classes(id),
        to_class_id TEXT REFERENCES classes(id),
        from_academic_year_id TEXT REFERENCES academic_years(id),
        to_academic_year_id TEXT REFERENCES academic_years(id),
        promotion_type TEXT CHECK(promotion_type IN ('promoted','retained','graduated','transferred')),
        promoted_by TEXT REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── REQUEST LOGS (analytics & monitoring) ──
    await query(`
      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        status_code INTEGER,
        duration_ms INTEGER,
        ip TEXT,
        user_id TEXT,
        institute_id TEXT,
        user_agent TEXT,
        error_message TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // ── SYSTEM METRICS (periodic snapshots) ──
    await query(`
      CREATE TABLE IF NOT EXISTS system_metrics (
        id TEXT PRIMARY KEY,
        metric_name TEXT NOT NULL,
        metric_value DOUBLE PRECISION NOT NULL,
        tags JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);


    // ── INDEXES ──
    const indexes = [
      'CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)',
      'CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)',
      'CREATE INDEX IF NOT EXISTS idx_users_institute ON users(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_users_active ON users(institute_id, is_active)',
      'CREATE INDEX IF NOT EXISTS idx_students_institute ON students(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_students_class ON students(class_id)',
      'CREATE INDEX IF NOT EXISTS idx_students_year ON students(academic_year_id)',
      'CREATE INDEX IF NOT EXISTS idx_students_parent ON students(parent_id)',
      'CREATE INDEX IF NOT EXISTS idx_students_status ON students(institute_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_teachers_institute ON teachers(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_teachers_status ON teachers(institute_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_attendance_institute ON attendance_records(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_attendance_student ON attendance_records(student_id)',
      'CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_records(date)',
      'CREATE INDEX IF NOT EXISTS idx_attendance_class_date ON attendance_records(class_id, date)',
      'CREATE INDEX IF NOT EXISTS idx_assignments_class ON assignments(class_id)',
      'CREATE INDEX IF NOT EXISTS idx_assignments_teacher ON assignments(teacher_id)',
      'CREATE INDEX IF NOT EXISTS idx_submissions_student ON assignment_submissions(student_id)',
      'CREATE INDEX IF NOT EXISTS idx_submissions_assignment ON assignment_submissions(assignment_id)',
      'CREATE INDEX IF NOT EXISTS idx_exams_institute ON exams(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_exams_class ON exams(class_id)',
      'CREATE INDEX IF NOT EXISTS idx_exam_results_student ON exam_results(student_id)',
      'CREATE INDEX IF NOT EXISTS idx_exam_results_exam ON exam_results(exam_id)',
      'CREATE INDEX IF NOT EXISTS idx_fee_payments_student ON fee_payments(student_id)',
      'CREATE INDEX IF NOT EXISTS idx_fee_payments_status ON fee_payments(institute_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_fee_payments_student_fee ON fee_payments(student_id, fee_structure_id)',
      'CREATE INDEX IF NOT EXISTS idx_fee_payments_paid_date ON fee_payments(institute_id, paid_date DESC, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_fee_payments_structure ON fee_payments(fee_structure_id)',
      'CREATE INDEX IF NOT EXISTS idx_notices_institute ON notices(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_notices_created ON notices(created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_timetable_class ON timetable(class_id, day_of_week)',
      'CREATE INDEX IF NOT EXISTS idx_syllabus_class_subject ON syllabus(class_id, subject_id)',
      'CREATE INDEX IF NOT EXISTS idx_audit_institute ON audit_logs(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read)',
      'CREATE INDEX IF NOT EXISTS idx_ai_insights_institute ON ai_insights(institute_id)',
      'CREATE INDEX IF NOT EXISTS idx_ai_insights_expires ON ai_insights(expires_at)',
      'CREATE INDEX IF NOT EXISTS idx_remarks_student ON teacher_remarks(student_id)',
      'CREATE INDEX IF NOT EXISTS idx_remarks_teacher ON teacher_remarks(teacher_id)',
      'CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token)',
      'CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_notification_log_user ON notification_log(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_notification_log_channel ON notification_log(channel, status)',
      'CREATE INDEX IF NOT EXISTS idx_request_logs_created ON request_logs(created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_request_logs_status ON request_logs(status_code)',
      'CREATE INDEX IF NOT EXISTS idx_request_logs_url ON request_logs(url)',
      'CREATE INDEX IF NOT EXISTS idx_request_logs_user ON request_logs(user_id)',
      'CREATE INDEX IF NOT EXISTS idx_system_metrics_name ON system_metrics(metric_name, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_subscription_plans_slug ON subscription_plans(slug)',
      'CREATE INDEX IF NOT EXISTS idx_subscription_plans_active ON subscription_plans(is_active, sort_order)',
    ];

    for (const idx of indexes) {
      await query(idx);
    }

    // Receipt numbers are unique per institute. Wrapped so that old duplicate receipt
    // numbers (typed by hand before auto-numbering) can't stop the server from starting.
    await query(`
      DO $$ BEGIN
        CREATE UNIQUE INDEX IF NOT EXISTS idx_fee_payments_receipt_unique
          ON fee_payments(institute_id, receipt_number) WHERE receipt_number IS NOT NULL;
      EXCEPTION WHEN others THEN
        RAISE NOTICE 'idx_fee_payments_receipt_unique not created: %', SQLERRM;
      END $$;
    `);

    // ── AUTO-UPDATE updated_at TRIGGER ──
    await query(`
      CREATE OR REPLACE FUNCTION update_updated_at_column()
      RETURNS TRIGGER AS $$
      BEGIN
        NEW.updated_at = NOW();
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);

    const tablesWithUpdatedAt = [
      'institutes', 'users', 'academic_years', 'classes',
      'students', 'teachers', 'attendance_records', 'timetable',
      'notices', 'syllabus', 'exams', 'exam_results', 'assignments',
      'assignment_submissions', 'fee_structures', 'fee_payments',
      'institute_role_permissions',
      'subscription_plans',
    ];

    for (const table of tablesWithUpdatedAt) {
      await query(`
        DROP TRIGGER IF EXISTS trigger_${table}_updated_at ON ${table};
        CREATE TRIGGER trigger_${table}_updated_at
          BEFORE UPDATE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
      `);
    }

    console.log('[DB] Multi-tenant schema created successfully');
  } catch (error) {
    console.error('[DB] Failed to create schema:', error.message);
    throw error;
  }
}
