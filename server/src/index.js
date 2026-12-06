import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { query, closePool } from './db/connection.js';
import { createSchema } from './db/schema.js';
import { requestIdMiddleware, requestLogger, startMetricsSnapshot } from './middleware/requestLogger.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';

// Route imports
import authRoutes from './routes/auth.js';
import studentRoutes from './routes/students.js';
import teacherRoutes from './routes/teachers.js';
import attendanceRoutes from './routes/attendance.js';
import noticeRoutes from './routes/notices.js';
import dashboardRoutes from './routes/dashboard.js';
import timetableRoutes from './routes/timetable.js';
import syllabusRoutes from './routes/syllabus.js';
import reportRoutes from './routes/reports.js';
import instituteRoutes from './routes/institutes.js';
import academicYearRoutes from './routes/academicYears.js';
import classRoutes from './routes/classes.js';
import subjectRoutes from './routes/subjects.js';
import assignmentRoutes from './routes/assignments.js';
import examRoutes from './routes/exams.js';
import feeRoutes from './routes/fees.js';
import accountantRoutes from './routes/accountants.js';
import remarkRoutes from './routes/remarks.js';
import notificationRoutes from './routes/notifications.js';
import gradingRoutes from './routes/grading.js';
import analyticsRoutes from './routes/analytics.js';
import monitoringRoutes from './routes/monitoring.js';
import holidayRoutes from './routes/holidays.js';
import settingsRoutes from './routes/settings.js';
import planRoutes from './routes/plans.js';
import aiRoutes from './routes/ai.js';
import seedRoutes from './routes/seed.js';
const app = express();
const PORT = process.env.PORT || 3001;

// Trust first proxy (Render, Vercel, etc.) so express-rate-limit sees real client IPs
app.set('trust proxy', 1);

// ── Security & parsing middleware ──
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());

// ── CORS – supports comma-separated origins in CORS_ORIGIN ──
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:8080')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        // Allow requests with no origin (server-to-server, curl, mobile apps)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        // Log rejected origin for debugging
        console.warn(`[CORS] Blocked origin: ${origin}. Allowed: ${allowedOrigins.join(', ')}`);
        callback(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Rate limiting (scalable for 10K users) ──
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    // A whole batch of students on the institute Wi-Fi shares one public IP
    max: 6000,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        error: { message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' },
    },
});
app.use('/api/', limiter);

// Stricter rate limit for auth
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    // Count only failed attempts, so a class logging in together from one Wi-Fi isn't blocked
    skipSuccessfulRequests: true,
    message: {
        success: false,
        error: { message: 'Too many login attempts, please try again later.', code: 'RATE_LIMITED' },
    },
});
app.use('/api/auth/login', authLimiter);

// ── Request tracking & logging ──
app.use(requestIdMiddleware);
app.use(requestLogger);

// ── Health check ──
app.get('/api/health', async (req, res) => {
    try {
        await query('SELECT 1');
        res.json({
            success: true,
            data: {
                status: 'healthy',
                database: 'PostgreSQL (Local)',
                timestamp: new Date().toISOString(),
                uptime: process.uptime(),
            },
        });
    } catch (error) {
        res.status(503).json({
            success: false,
            error: { message: 'Database unavailable', code: 'SERVICE_UNAVAILABLE' },
        });
    }
});

// ── API Routes ──
app.use('/api/auth', authRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/teachers', teacherRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/notices', noticeRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/timetable', timetableRoutes);
app.use('/api/syllabus', syllabusRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/institutes', instituteRoutes);
app.use('/api/academic-years', academicYearRoutes);
app.use('/api/classes', classRoutes);
app.use('/api/subjects', subjectRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/exams', examRoutes);
app.use('/api/fees', feeRoutes);
app.use('/api/accountants', accountantRoutes);
app.use('/api/remarks', remarkRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/grading', gradingRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/monitoring', monitoringRoutes);
app.use('/api/holidays', holidayRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/seed', seedRoutes);

// ── 404 & Error handlers ──
app.use(notFoundHandler);
app.use(errorHandler);

// ── Initialize database & start server ──
async function startServer() {
    try {
        await createSchema();
        console.log('[SERVER] Database schema initialized (PostgreSQL)');
    } catch (error) {
        console.error('[SERVER] Failed to initialize database:', error.message);
        process.exit(1);
    }

    app.listen(PORT, () => {
        console.log(`[SERVER] Orbital Career Institute API running on http://localhost:${PORT}`);
        console.log(`[SERVER] Health check: http://localhost:${PORT}/api/health`);
        console.log(`[SERVER] Database: PostgreSQL (Local)`);
        console.log(`[SERVER] Environment: ${process.env.NODE_ENV || 'development'}`);
        startMetricsSnapshot();
        console.log('[SERVER] Metrics snapshot started (every 5 min)');
    });
}

startServer();

// ── Graceful shutdown ──
const shutdown = async (signal) => {
    console.log(`[SERVER] ${signal} received. Shutting down gracefully...`);
    await closePool();
    process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', async (error) => {
    console.error('[SERVER] Uncaught exception:', error.message);
    console.error(error.stack);
    await closePool();
    process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
    console.error('[SERVER] Unhandled rejection:', reason);
    await closePool();
    process.exit(1);
});

export default app;
