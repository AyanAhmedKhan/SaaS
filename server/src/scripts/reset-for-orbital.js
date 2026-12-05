// One-time reset: wipe ALL existing data (demo institutes, students, teachers,
// fees, attendance, ...) and start clean with a single Orbital Career Institute.
//
// Keeps: super admin login(s) and subscription plans.
// Creates: the Orbital institute, the current academic year, one institute admin.
//
// Usage (from server/):
//   ORBITAL_ADMIN_EMAIL=admin@example.com ORBITAL_ADMIN_PASSWORD='********' \
//     node src/scripts/reset-for-orbital.js --confirm
//
// Without --confirm it only prints what it would delete. It cannot be undone.

import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { query, getClient, closePool } from '../db/connection.js';
import { createSchema } from '../db/schema.js';

const KEEP_TABLES = new Set(['subscription_plans']);
const INSTITUTE = { id: 'inst_orbital', name: 'Orbital Career Institute', code: 'ORBITAL' };

const confirm = process.argv.includes('--confirm');
const adminEmail = process.env.ORBITAL_ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.ORBITAL_ADMIN_PASSWORD;
const adminName = process.env.ORBITAL_ADMIN_NAME?.trim() || 'Orbital Admin';

function currentAcademicYear(today = new Date()) {
    // April–March session
    const start = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
    return {
        name: `${start}-${String(start + 1).slice(-2)}`,
        start_date: `${start}-04-01`,
        end_date: `${start + 1}-03-31`,
    };
}

async function main() {
    const dbHost = (process.env.DATABASE_URL || '').replace(/^.*@/, '').replace(/[/?].*$/, '');
    console.log(`Database: ${dbHost || '(DATABASE_URL not set)'}`);

    const { rows: tables } = await query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
    );
    const wipe = tables.map(t => t.table_name).filter(t => !KEEP_TABLES.has(t));

    const counts = [];
    for (const t of wipe) {
        const { rows } = await query(`SELECT COUNT(*)::int AS n FROM "${t}"`);
        if (rows[0].n > 0) counts.push(`${t}: ${rows[0].n}`);
    }
    const { rows: supers } = await query(`SELECT * FROM users WHERE role = 'super_admin'`);

    console.log(`\nRows that will be deleted:\n  ${counts.join('\n  ') || '(none)'}`);
    console.log(`\nSuper admin logins kept: ${supers.map(u => u.email).join(', ') || '(none)'}`);

    if (!confirm) {
        console.log('\nDry run only. Re-run with --confirm to delete everything above.');
        return;
    }
    if (!adminEmail || !adminPassword || adminPassword.length < 8) {
        throw new Error('Set ORBITAL_ADMIN_EMAIL and ORBITAL_ADMIN_PASSWORD (8+ characters) before running with --confirm.');
    }

    await createSchema(); // make sure every table/column exists before refilling

    const client = await getClient();
    try {
        await client.query('BEGIN');
        await client.query(`TRUNCATE ${wipe.map(t => `"${t}"`).join(', ')} RESTART IDENTITY CASCADE`);

        for (const u of supers) {
            const cols = Object.keys(u);
            await client.query(
                `INSERT INTO users (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
                cols.map(c => u[c])
            );
        }

        await client.query(
            `INSERT INTO institutes (id, name, code, email) VALUES ($1, $2, $3, $4)`,
            [INSTITUTE.id, INSTITUTE.name, INSTITUTE.code, adminEmail]
        );

        const ay = currentAcademicYear();
        await client.query(
            `INSERT INTO academic_years (id, institute_id, name, start_date, end_date, is_current) VALUES ($1, $2, $3, $4, $5, true)`,
            [`ay_${randomUUID().replace(/-/g, '').substring(0, 10)}`, INSTITUTE.id, ay.name, ay.start_date, ay.end_date]
        );

        // Default grade bands (editable later in Settings)
        const grades = [['A+', 90, 100, 10], ['A', 80, 89.99, 9], ['B+', 70, 79.99, 8], ['B', 60, 69.99, 7], ['C', 33, 59.99, 5], ['F', 0, 32.99, 0]];
        for (const [i, [g, min, max, gp]] of grades.entries()) {
            await client.query(
                `INSERT INTO grading_systems (id, institute_id, name, grade, min_percentage, max_percentage, grade_point, is_default)
                 VALUES ($1, $2, $3, $3, $4, $5, $6, true)`,
                [`grd_${i}_${INSTITUTE.id}`, INSTITUTE.id, g, min, max, gp]
            );
        }

        await client.query(
            `INSERT INTO users (id, institute_id, name, email, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'institute_admin')`,
            [`u_${randomUUID().replace(/-/g, '').substring(0, 10)}`, INSTITUTE.id, adminName, adminEmail, bcrypt.hashSync(adminPassword, 12)]
        );

        await client.query('COMMIT');
        console.log(`\nDone. ${INSTITUTE.name} is set up with academic year ${ay.name}.`);
        console.log(`Institute admin login: ${adminEmail}`);
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

main()
    .catch(err => { console.error('\nReset failed, nothing was changed:', err.message); process.exitCode = 1; })
    .finally(() => closePool());
