import { mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isYmdSeoulCalendarDate } from '$lib/server/date-seoul';
import {
	normalizeAttendanceReasonForStore,
	shouldLogAttendanceChange,
	attendanceStatusLabelKo
} from '$lib/server/attendance-audit';
import type { AttendanceStatus } from '$lib/server/models/attendance';
import {
	validateAcademyInquiryCreateInput,
	type AcademyInquiryCreateInput,
	type AcademyInquiryStatus
} from '$lib/server/models/academy-inquiry';
import {
	defaultInviteExpiresAt,
	validateInviteChannelFields
} from '$lib/server/models/academy-invite';
import {
	suggestDepositMatches,
	type DepositMatchSuggestion,
	type InvoiceLineForMatching
} from '$lib/server/banking/deposit-matching';

export type SimulationRole = 'super_admin' | 'academy_admin' | 'office' | 'teacher' | 'parent';

export type SimulationUser = {
	id: string;
	name: string;
	email: string;
	role: SimulationRole;
	academyId: string;
	linkedTeacherId: string | null;
};

const DEFAULT_DB_PATH = resolve('.simulation/academy.sqlite');
let database: DatabaseSync | null = null;

function dbPath(): string {
	return process.env.SIMULATION_DB_PATH?.trim() || DEFAULT_DB_PATH;
}

const LOCAL_INVITE_SCHEMA = `CREATE TABLE IF NOT EXISTS local_academy_invites (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			email TEXT,
			phone TEXT,
			role TEXT NOT NULL CHECK(role IN ('academy_admin','office','teacher','parent')),
			linked_teacher_id TEXT,
			created_by_user_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			status TEXT NOT NULL CHECK(status='local_only'),
			UNIQUE(academy_id,email),
			UNIQUE(academy_id,phone),
			CHECK ((role='parent' AND phone IS NOT NULL AND email IS NULL) OR
				(role IN ('academy_admin','office','teacher') AND email IS NOT NULL AND phone IS NULL)),
			CHECK (role='teacher' OR linked_teacher_id IS NULL)
		);`;

function migrateLocalInviteRoles(db: DatabaseSync): void {
	db.exec('BEGIN IMMEDIATE');
	try {
		const schema = db
			.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='local_academy_invites'")
			.get();
		if (typeof schema?.sql !== 'string') throw new Error('Local invitation schema missing');
		if (!schema.sql.includes("'academy_admin'")) {
			db.exec('ALTER TABLE local_academy_invites RENAME TO local_academy_invites_legacy');
			db.exec(LOCAL_INVITE_SCHEMA);
			db.exec('INSERT INTO local_academy_invites SELECT * FROM local_academy_invites_legacy');
			db.exec('DROP TABLE local_academy_invites_legacy');
		}
		db.exec('COMMIT');
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

function getDatabase(): DatabaseSync {
	if (database) return database;
	const path = dbPath();
	mkdirSync(dirname(path), { recursive: true });
	database = new DatabaseSync(path);
	database.exec('PRAGMA foreign_keys = ON;');
	database.exec(`
		CREATE TABLE IF NOT EXISTS academies (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			trial_ends_at TEXT
		);
		CREATE TABLE IF NOT EXISTS memberships (
			user_id TEXT NOT NULL,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			role TEXT NOT NULL,
			linked_teacher_id TEXT,
			PRIMARY KEY (user_id, academy_id)
		);
		CREATE TABLE IF NOT EXISTS academy_flags (
			academy_id TEXT PRIMARY KEY REFERENCES academies(id),
			billing_auto_import INTEGER NOT NULL,
			parent_portal_enabled INTEGER NOT NULL,
			communications_enabled INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			email TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS user_notification_preferences (
			user_id TEXT PRIMARY KEY REFERENCES users(id),
			email_notify_consent_at TEXT,
			revision TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS teachers (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			name TEXT NOT NULL,
			subject TEXT
		);
		CREATE TABLE IF NOT EXISTS academy_inquiries (
			id TEXT PRIMARY KEY,
			academy_name TEXT NOT NULL,
			contact_name TEXT NOT NULL,
			phone TEXT NOT NULL,
			email TEXT NOT NULL,
			region TEXT NOT NULL,
			memo TEXT,
			status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','contacted','trial','approved','rejected')),
			trial_days INTEGER CHECK(trial_days >= 1),
			academy_id TEXT REFERENCES academies(id),
			processed_by_user_id TEXT,
			processed_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS academy_inquiries_status ON academy_inquiries(status);
		CREATE INDEX IF NOT EXISTS academy_inquiries_created_at ON academy_inquiries(created_at DESC);
		CREATE INDEX IF NOT EXISTS academy_inquiries_email ON academy_inquiries(email);
		${LOCAL_INVITE_SCHEMA}
		CREATE TABLE IF NOT EXISTS students (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			name TEXT NOT NULL,
			grade TEXT,
			guardian_name TEXT,
			guardian_phone TEXT
		);
		CREATE UNIQUE INDEX IF NOT EXISTS students_academy_id ON students(academy_id,id);
		CREATE TABLE IF NOT EXISTS parent_student_links (
			academy_id TEXT NOT NULL,
			parent_user_id TEXT NOT NULL REFERENCES users(id),
			student_id TEXT NOT NULL,
			PRIMARY KEY (academy_id,parent_user_id,student_id),
			FOREIGN KEY (academy_id,student_id) REFERENCES students(academy_id,id),
			FOREIGN KEY (parent_user_id,academy_id) REFERENCES memberships(user_id,academy_id)
		);
		CREATE TRIGGER IF NOT EXISTS parent_link_require_parent
		BEFORE INSERT ON parent_student_links
		WHEN NOT EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
			WHERE m.user_id=NEW.parent_user_id AND m.academy_id=NEW.academy_id AND m.role='parent')
		BEGIN SELECT RAISE(ABORT,'Parent membership required'); END;
		CREATE TRIGGER IF NOT EXISTS parent_link_immutable
		BEFORE UPDATE ON parent_student_links
		BEGIN SELECT RAISE(ABORT,'Replace parent links explicitly'); END;
		CREATE INDEX IF NOT EXISTS parent_links_student ON parent_student_links(student_id);
		CREATE TRIGGER IF NOT EXISTS parent_link_membership_deleted
		AFTER DELETE ON memberships
		BEGIN DELETE FROM parent_student_links WHERE academy_id=OLD.academy_id AND parent_user_id=OLD.user_id; END;
		CREATE TRIGGER IF NOT EXISTS parent_link_membership_changed
		BEFORE UPDATE OF role,user_id,academy_id ON memberships
		WHEN NEW.role<>'parent' OR NEW.user_id<>OLD.user_id OR NEW.academy_id<>OLD.academy_id
		BEGIN DELETE FROM parent_student_links WHERE academy_id=OLD.academy_id AND parent_user_id=OLD.user_id; END;
		CREATE TABLE IF NOT EXISTS courses (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			name TEXT NOT NULL,
			teacher_id TEXT
		);
		CREATE TABLE IF NOT EXISTS enrollments (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			student_id TEXT NOT NULL,
			course_id TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS invoices (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			enrollment_id TEXT,
			student_id TEXT NOT NULL,
			amount_krw INTEGER NOT NULL,
			status TEXT NOT NULL,
			due_date TEXT,
			description TEXT NOT NULL DEFAULT '수강료'
		);
		CREATE TABLE IF NOT EXISTS announcements (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			title TEXT NOT NULL,
			body TEXT NOT NULL,
			created_by_user_id TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS announcements_academy_id ON announcements(academy_id,id);
		CREATE TABLE IF NOT EXISTS announcement_audiences (
			academy_id TEXT NOT NULL,
			announcement_id TEXT NOT NULL,
			target_type TEXT NOT NULL CHECK(target_type IN ('all','student','course')),
			target_id TEXT,
			PRIMARY KEY (academy_id,announcement_id),
			FOREIGN KEY (academy_id,announcement_id) REFERENCES announcements(academy_id,id) ON DELETE CASCADE,
			CHECK ((target_type='all' AND target_id IS NULL) OR (target_type IN ('student','course') AND target_id IS NOT NULL AND length(target_id)>0))
		);
		CREATE TABLE IF NOT EXISTS attendance (
			enrollment_id TEXT NOT NULL,
			session_date TEXT NOT NULL,
			status TEXT NOT NULL,
			reason TEXT,
			PRIMARY KEY (enrollment_id, session_date)
		);
		CREATE TABLE IF NOT EXISTS attendance_audit (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			course_id TEXT NOT NULL,
			enrollment_id TEXT NOT NULL,
			session_date TEXT NOT NULL,
			actor_user_id TEXT NOT NULL,
			previous_status TEXT NOT NULL,
			previous_reason TEXT NOT NULL,
			new_status TEXT NOT NULL,
			new_reason TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS attendance_audit_scope ON attendance_audit(academy_id, course_id, session_date, created_at);
		CREATE TABLE IF NOT EXISTS makeup_sessions (
			id TEXT PRIMARY KEY,
			enrollment_id TEXT NOT NULL,
			session_date TEXT NOT NULL,
			session_time TEXT,
			description TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS leads (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL REFERENCES academies(id),
			student_name TEXT NOT NULL,
			guardian_name TEXT NOT NULL,
			phone TEXT NOT NULL,
			memo TEXT,
			source TEXT NOT NULL,
			status TEXT NOT NULL,
			student_id TEXT,
			created_at TEXT NOT NULL,
			converted_at TEXT,
			enrolled_at TEXT,
			close_reason TEXT,
			created_by_user_id TEXT
		);
		CREATE TABLE IF NOT EXISTS deposits (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL,
			amount_krw INTEGER NOT NULL,
			deposited_at TEXT NOT NULL,
			memo TEXT,
			external_ref TEXT,
			status TEXT NOT NULL DEFAULT 'unmatched'
		);
		CREATE TABLE IF NOT EXISTS payments (
			id TEXT PRIMARY KEY,
			academy_id TEXT NOT NULL,
			invoice_id TEXT NOT NULL,
			amount_krw INTEGER NOT NULL,
			paid_at TEXT NOT NULL,
			method TEXT NOT NULL,
			recorded_by_user_id TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS deposit_matches (
			deposit_id TEXT PRIMARY KEY REFERENCES deposits(id),
			academy_id TEXT NOT NULL REFERENCES academies(id),
			invoice_id TEXT NOT NULL UNIQUE REFERENCES invoices(id),
			payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id),
			match_token TEXT NOT NULL,
			matched_by_user_id TEXT NOT NULL,
			matched_at TEXT NOT NULL
		);
	`);
	try {
		database.exec('ALTER TABLE students ADD COLUMN guardian_name TEXT');
	} catch {
		/* existing schema */
	}
	try {
		database.exec('ALTER TABLE students ADD COLUMN guardian_phone TEXT');
	} catch {
		/* existing schema */
	}
	try {
		database.exec('ALTER TABLE invoices ADD COLUMN enrollment_id TEXT');
	} catch {
		/* existing schema */
	}
	// Existing invoices have no recorded due date; keep it unknown.
	if (
		!database
			.prepare('PRAGMA table_info(invoices)')
			.all()
			.some((column) => column.name === 'due_date')
	)
		database.exec('ALTER TABLE invoices ADD COLUMN due_date TEXT');
	// Keep the same default description shown by previous SQLite versions.
	if (
		!database
			.prepare('PRAGMA table_info(invoices)')
			.all()
			.some((column) => column.name === 'description')
	)
		database.exec("ALTER TABLE invoices ADD COLUMN description TEXT NOT NULL DEFAULT '수강료'");
	// Additive migration only: existing conversion timestamps are never fabricated.
	if (
		!database
			.prepare('PRAGMA table_info(leads)')
			.all()
			.some((column) => column.name === 'converted_at')
	)
		database.exec('ALTER TABLE leads ADD COLUMN converted_at TEXT');
	if (
		!database
			.prepare('PRAGMA table_info(leads)')
			.all()
			.some((column) => column.name === 'enrolled_at')
	)
		database.exec('ALTER TABLE leads ADD COLUMN enrolled_at TEXT');
	if (
		!database
			.prepare('PRAGMA table_info(leads)')
			.all()
			.some((column) => column.name === 'close_reason')
	)
		database.exec('ALTER TABLE leads ADD COLUMN close_reason TEXT');
	// Historical and public applications have no verified staff creator.
	if (
		!database
			.prepare('PRAGMA table_info(leads)')
			.all()
			.some((column) => column.name === 'created_by_user_id')
	)
		database.exec('ALTER TABLE leads ADD COLUMN created_by_user_id TEXT');
	try {
		migrateLocalInviteRoles(database);
	} catch (err) {
		database.close();
		database = null;
		throw err;
	}
	return database;
}

export function ensureSimulationSeed(): void {
	const db = getDatabase();
	const academy = db.prepare('SELECT id FROM academies WHERE id = ?').get('academy-demo') as
		| { id: string }
		| undefined;
	// Existing databases must not silently restore revoked memberships.
	if (academy) return;

	db.exec('BEGIN');
	try {
		db.prepare('INSERT INTO academies (id, name, status) VALUES (?, ?, ?)').run(
			'academy-demo',
			'시뮬레이션 학원',
			'active'
		);
		const user = db.prepare('INSERT INTO users (id, name, email) VALUES (?, ?, ?)');
		user.run('testuser', '테스트 관리자', 'test@example.com');
		user.run('superadmin', '전체관리자(시뮬레이션)', 'superadmin@example.com');
		user.run('teacher-demo', '시뮬레이션 강사', 'teacher@example.com');
		user.run('parent-kim', '김 학부모', 'parent-kim@example.com');
		const membership = db.prepare(
			'INSERT INTO memberships (user_id, academy_id, role, linked_teacher_id) VALUES (?, ?, ?, ?)'
		);
		membership.run('testuser', 'academy-demo', 'academy_admin', null);
		membership.run('superadmin', 'academy-demo', 'super_admin', null);
		membership.run('teacher-demo', 'academy-demo', 'teacher', 'teacher-demo');
		membership.run('parent-kim', 'academy-demo', 'parent', null);
		db.prepare('INSERT INTO teachers (id, academy_id, name, subject) VALUES (?, ?, ?, ?)').run(
			'teacher-demo',
			'academy-demo',
			'시뮬레이션 강사',
			'수학'
		);
		const student = db.prepare(
			'INSERT INTO students (id, academy_id, name, grade) VALUES (?, ?, ?, ?)'
		);
		student.run('student-1', 'academy-demo', '김학생', '중1');
		student.run('student-2', 'academy-demo', '이학생', '초6');
		db.prepare('INSERT INTO courses (id, academy_id, name, teacher_id) VALUES (?, ?, ?, ?)').run(
			'course-1',
			'academy-demo',
			'중등 수학',
			'teacher-demo'
		);
		db.prepare(
			'INSERT INTO enrollments (id, academy_id, student_id, course_id) VALUES (?, ?, ?, ?)'
		).run('enrollment-1', 'academy-demo', 'student-1', 'course-1');
		db.prepare(
			'INSERT INTO invoices (id, academy_id, enrollment_id, student_id, amount_krw, status) VALUES (?, ?, ?, ?, ?, ?)'
		).run('invoice-1', 'academy-demo', 'enrollment-1', 'student-1', 180000, 'open');
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

type SimulationMembership = SimulationUser & {
	academyName: string;
	status: string;
	trialEndsAt: string | null;
};

function readSimulationMemberships(userId: string): SimulationMembership[] {
	if (!userId) return [];
	const rows = getDatabase()
		.prepare(
			`SELECT u.id,u.name,u.email,m.role,m.academy_id AS academyId,
		m.linked_teacher_id AS linkedTeacherId,a.name AS academyName,a.status,a.trial_ends_at AS trialEndsAt
		FROM users u JOIN memberships m ON m.user_id=u.id JOIN academies a ON a.id=m.academy_id
		WHERE u.id=? ORDER BY m.academy_id`
		)
		.all(userId) as SimulationMembership[];
	return rows.filter((row) => {
		if (!['super_admin', 'academy_admin', 'office', 'teacher', 'parent'].includes(row.role))
			return false;
		if (row.status === 'active') return true;
		if (
			row.status === 'trial' &&
			(row.trialEndsAt === null ||
				(Number.isFinite(Date.parse(row.trialEndsAt)) && Date.parse(row.trialEndsAt) >= Date.now()))
		)
			return true;
		return (
			(row.status === 'inactive' || row.status === 'trial') &&
			['super_admin', 'parent'].includes(row.role)
		);
	});
}

export function simulationMemberships(userId: string): SimulationMembership[] {
	ensureSimulationSeed();
	return readSimulationMemberships(userId);
}

// Notice-only lookup. Never restore an expired staff membership to the work context.
export function simulationExpiredStaffContext(
	userId: string,
	academyId?: string
): { academyId: string; role: 'academy_admin' | 'office' | 'teacher' } | null {
	if (!userId) return null;
	const rows = getDatabase()
		.prepare(
			"SELECT m.academy_id AS academyId,m.role,a.trial_ends_at FROM memberships m JOIN users u ON u.id=m.user_id JOIN academies a ON a.id=m.academy_id WHERE m.user_id=? AND (? IS NULL OR m.academy_id=?) AND m.role IN ('academy_admin','office','teacher') AND a.status='trial' AND a.trial_ends_at IS NOT NULL"
		)
		.all(userId, academyId ?? null, academyId ?? null) as {
		academyId: string;
		role: 'academy_admin' | 'office' | 'teacher';
		trial_ends_at: string;
	}[];
	const now = Date.now();
	const expired = rows.filter((row) => {
		const end = Date.parse(row.trial_ends_at);
		return !Number.isFinite(end) || end < now;
	});
	// Without a selected tenant, use only a single unambiguous notice context.
	if (expired.length !== 1) return null;
	return { academyId: expired[0].academyId, role: expired[0].role };
}

function selectedSimulationMembership(
	userId: string,
	selected?: string | null
): SimulationMembership | null {
	const rows = readSimulationMemberships(userId);
	if (selected === null) return null;
	if (selected !== undefined) return rows.find((row) => row.academyId === selected) ?? null;
	return rows.find((row) => row.academyId === 'academy-demo') ?? rows[0] ?? null;
}

export function simulationUser(userId: string, selected?: string | null): SimulationUser | null {
	ensureSimulationSeed();
	return selectedSimulationMembership(userId, selected);
}

export function simulationCanAccessCourse(userId: string, courseId: string): boolean {
	const user = simulationUser(userId);
	if (!user || user.role === 'parent') return false;
	if (user.role !== 'teacher') return true;
	return Boolean(
		getDatabase()
			.prepare('SELECT 1 FROM courses WHERE id = ? AND academy_id = ? AND teacher_id = ?')
			.get(courseId, user.academyId, user.linkedTeacherId)
	);
}

export function simulationCanAccessEnrollment(userId: string, enrollmentId: string): boolean {
	const user = simulationUser(userId);
	if (!user || user.role === 'parent') return false;
	if (user.role !== 'teacher')
		return Boolean(
			getDatabase()
				.prepare('SELECT 1 FROM enrollments WHERE id = ? AND academy_id = ?')
				.get(enrollmentId, user.academyId)
		);
	return Boolean(
		getDatabase()
			.prepare(
				'SELECT 1 FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE e.id = ? AND e.academy_id = ? AND c.teacher_id = ?'
			)
			.get(enrollmentId, user.academyId, user.linkedTeacherId)
	);
}

export function simulationDashboard(academyId: string) {
	ensureSimulationSeed();
	const db = getDatabase();
	const count = (table: string) =>
		(
			db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE academy_id = ?`).get(academyId) as {
				count: number;
			}
		)?.count ?? 0;
	const invoice = db
		.prepare(
			"SELECT COUNT(*) AS count, COALESCE(SUM(MAX(0,amount_krw - COALESCE((SELECT SUM(p.amount_krw) FROM payments p WHERE p.academy_id = invoices.academy_id AND p.invoice_id = invoices.id),0))), 0) AS total FROM invoices WHERE academy_id = ? AND status = 'open'"
		)
		.get(academyId) as { count: number; total: number };
	return {
		studentCount: count('students'),
		courseCount: count('courses'),
		enrollmentCount: count('enrollments'),
		openInvoiceCount: invoice.count,
		openInvoiceTotalKrw: invoice.total,
		unmatchedDepositCount: (
			db
				.prepare("SELECT COUNT(*) AS count FROM deposits WHERE academy_id=? AND status='unmatched'")
				.get(academyId) as { count: number }
		).count,
		makeupSessionCount: countScopedMakeups(db, [academyId, 0, null]),
		teacherCount: count('teachers'),
		dbError: null as string | null
	};
}

export function simulationStudents(academyId: string, query: string) {
	ensureSimulationSeed();
	const db = getDatabase();
	const rows = (
		query
			? db
					.prepare(
						'SELECT id, name, grade FROM students WHERE academy_id = ? AND name LIKE ? ORDER BY name'
					)
					.all(academyId, `%${query}%`)
			: db
					.prepare('SELECT id, name, grade FROM students WHERE academy_id = ? ORDER BY name')
					.all(academyId)
	) as Array<{ id: string; name: string; grade: string | null }>;
	return rows;
}

export function simulationCreateStudent(academyId: string, name: string, grade?: string): void {
	ensureSimulationSeed();
	getDatabase()
		.prepare('INSERT INTO students (id, academy_id, name, grade) VALUES (?, ?, ?, ?)')
		.run(`student-${randomUUID()}`, academyId, name, grade || null);
}

/** No cascade: dependent academic, billing and conversion records must survive. */
export function simulationDeleteStudent(
	academyId: string,
	id: string
): 'ok' | 'missing' | 'referenced' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!db.prepare('SELECT 1 FROM students WHERE academy_id = ? AND id = ?').get(academyId, id)) {
			db.exec('COMMIT');
			return 'missing';
		}
		// Student IDs are globally unique. Even inconsistent references must not be orphaned.
		const referenced = db
			.prepare(
				`SELECT 1 FROM enrollments WHERE student_id = ?
			UNION ALL SELECT 1 FROM invoices WHERE student_id = ?
			UNION ALL SELECT 1 FROM leads WHERE student_id = ?
			UNION ALL SELECT 1 FROM parent_student_links WHERE student_id = ? LIMIT 1`
			)
			.get(id, id, id, id);
		if (referenced) {
			db.exec('COMMIT');
			return 'referenced';
		}
		const result = db
			.prepare('DELETE FROM students WHERE academy_id = ? AND id = ?')
			.run(academyId, id);
		db.exec('COMMIT');
		return result.changes > 0 ? 'ok' : 'missing';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

export function simulationStudent(academyId: string, id: string) {
	ensureSimulationSeed();
	return getDatabase()
		.prepare(
			'SELECT id, name, grade, guardian_name AS guardianName, guardian_phone AS guardianPhone FROM students WHERE academy_id = ? AND id = ?'
		)
		.get(academyId, id) as
		| {
				id: string;
				name: string;
				grade: string | null;
				guardianName: string | null;
				guardianPhone: string | null;
		  }
		| undefined;
}

/** Existing identities only: contact fields do not establish account authority. */
function parentLinkActor(userId: string, academyId: string, role: SimulationRole) {
	const member = readSimulationMemberships(userId).find((m) => m.academyId === academyId);
	return (
		member &&
		member.role === role &&
		['academy_admin', 'office', 'super_admin'].includes(member.role)
	);
}

export function simulationParentLinkData(
	userId: string,
	academyId: string,
	role: SimulationRole,
	studentId: string
) {
	ensureSimulationSeed();
	const db = getDatabase();
	if (
		!parentLinkActor(userId, academyId, role) ||
		!db.prepare('SELECT 1 FROM students WHERE academy_id=? AND id=?').get(academyId, studentId)
	)
		return null;
	const rows = db
		.prepare(
			`SELECT m.user_id AS parentUserId, EXISTS (
			SELECT 1 FROM parent_student_links l WHERE l.academy_id=m.academy_id
			AND l.parent_user_id=m.user_id AND l.student_id=?
		) AS linked FROM memberships m JOIN users u ON u.id=m.user_id
		WHERE m.academy_id=? AND m.role='parent' ORDER BY m.user_id`
		)
		.all(studentId, academyId) as Array<{ parentUserId: string; linked: number }>;
	return {
		linkedParents: rows.filter((r) => r.linked).map(({ parentUserId }) => ({ parentUserId })),
		candidateParents: rows.filter((r) => !r.linked).map(({ parentUserId }) => ({ parentUserId }))
	};
}

export function simulationMutateParentLink(
	userId: string,
	academyId: string,
	role: SimulationRole,
	studentId: string,
	parentUserId: string,
	action: 'link' | 'unlink'
): 'ok' | 'denied' | 'student_missing' | 'parent_missing' | 'duplicate' | 'link_missing' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		let result: ReturnType<typeof simulationMutateParentLink>;
		if (!parentLinkActor(userId, academyId, role)) {
			result = 'denied';
		} else if (
			!db.prepare('SELECT 1 FROM students WHERE academy_id=? AND id=?').get(academyId, studentId)
		) {
			result = 'student_missing';
		} else if (
			!db
				.prepare(
					`SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
			WHERE m.academy_id=? AND m.user_id=? AND m.role='parent'`
				)
				.get(academyId, parentUserId)
		) {
			result = action === 'link' ? 'parent_missing' : 'link_missing';
		} else if (action === 'link') {
			const changed = db
				.prepare(
					`INSERT INTO parent_student_links(academy_id,parent_user_id,student_id)
				VALUES (?,?,?) ON CONFLICT(academy_id,parent_user_id,student_id) DO NOTHING`
				)
				.run(academyId, parentUserId, studentId);
			result = changed.changes ? 'ok' : 'duplicate';
		} else {
			const changed = db
				.prepare(
					'DELETE FROM parent_student_links WHERE academy_id=? AND parent_user_id=? AND student_id=?'
				)
				.run(academyId, parentUserId, studentId);
			result = changed.changes ? 'ok' : 'link_missing';
		}
		db.exec('COMMIT');
		return result;
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

// A teacher may designate an existing parent only for a current, valid assigned enrollment.
// Use the exact enrollment from the attendance roster, never a caller-supplied student ID.
function teacherParentEnrollment(
	db: DatabaseSync,
	scope: SimulationAttendanceScope,
	enrollmentId: string
) {
	const member = attendanceMember(scope);
	if (!member || member.role !== 'teacher' || !member.linkedTeacherId) return null;
	return (
		(db
			.prepare(
				`
 SELECT s.id AS studentId,s.name AS studentName,c.name AS courseName
 FROM enrollments e
 JOIN students s ON s.id=e.student_id AND s.academy_id=e.academy_id
 JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id
 JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=e.academy_id
 WHERE e.academy_id=? AND e.id=? AND t.id=?`
			)
			.get(member.academyId, enrollmentId, member.linkedTeacherId) as
			| { studentId: string; studentName: string; courseName: string }
			| undefined) ?? null
	);
}

export function simulationTeacherParentLinkData(
	scope: SimulationAttendanceScope,
	enrollmentId: string
) {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const student = teacherParentEnrollment(db, scope, enrollmentId);
		if (!student) return null;
		const rows = db
			.prepare(
				`
   SELECT m.user_id AS parentUserId, EXISTS (
    SELECT 1 FROM parent_student_links l WHERE l.academy_id=m.academy_id
    AND l.parent_user_id=m.user_id AND l.student_id=?
   ) AS linked FROM memberships m JOIN users u ON u.id=m.user_id
   WHERE m.academy_id=? AND m.role='parent' ORDER BY m.user_id
  `
			)
			.all(student.studentId, scope.academyId) as Array<{ parentUserId: string; linked: number }>;
		return {
			studentName: student.studentName,
			courseName: student.courseName,
			linkedParents: rows.filter((r) => r.linked).map(({ parentUserId }) => ({ parentUserId })),
			candidateParents: rows.filter((r) => !r.linked).map(({ parentUserId }) => ({ parentUserId }))
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

export function simulationTeacherLinkParent(
	scope: SimulationAttendanceScope,
	enrollmentId: string,
	parentUserId: string
): 'ok' | 'denied' | 'duplicate' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const student = teacherParentEnrollment(db, scope, enrollmentId);
		if (
			!student ||
			!db
				.prepare(
					`
   SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
   WHERE m.academy_id=? AND m.user_id=? AND m.role='parent'
  `
				)
				.get(scope.academyId, parentUserId)
		) {
			db.exec('ROLLBACK');
			return 'denied';
		}
		const changed = db
			.prepare(
				`
   INSERT INTO parent_student_links(academy_id,parent_user_id,student_id)
   VALUES (?,?,?) ON CONFLICT(academy_id,parent_user_id,student_id) DO NOTHING
  `
			)
			.run(scope.academyId, parentUserId, student.studentId);
		db.exec('COMMIT');
		return changed.changes ? 'ok' : 'duplicate';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

export function simulationUpdateStudent(
	academyId: string,
	id: string,
	name: string,
	grade: string | undefined,
	guardianName: string | undefined,
	guardianPhone: string | undefined
): boolean {
	ensureSimulationSeed();
	return (
		getDatabase()
			.prepare(
				'UPDATE students SET name = ?, grade = ?, guardian_name = ?, guardian_phone = ? WHERE academy_id = ? AND id = ?'
			)
			.run(name, grade || null, guardianName || null, guardianPhone || null, academyId, id)
			.changes > 0
	);
}

export function simulationTeachers(academyId: string, query = '') {
	ensureSimulationSeed();
	const db = getDatabase();
	return (
		query
			? db
					.prepare(
						'SELECT id, name, subject FROM teachers WHERE academy_id = ? AND name LIKE ? ORDER BY name'
					)
					.all(academyId, `%${query}%`)
			: db
					.prepare('SELECT id, name, subject FROM teachers WHERE academy_id = ? ORDER BY name')
					.all(academyId)
	) as Array<{ id: string; name: string; subject: string | null }>;
}

export function simulationCreateTeacher(academyId: string, name: string, subject?: string): void {
	ensureSimulationSeed();
	getDatabase()
		.prepare('INSERT INTO teachers (id, academy_id, name, subject) VALUES (?, ?, ?, ?)')
		.run(`teacher-${randomUUID()}`, academyId, name, subject || null);
}

/** Profiles and login memberships are independent; never cascade or orphan either. */
export function simulationDeleteTeacher(
	academyId: string,
	id: string
): 'ok' | 'missing' | 'referenced' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!db.prepare('SELECT 1 FROM teachers WHERE academy_id=? AND id=?').get(academyId, id)) {
			db.exec('COMMIT');
			return 'missing';
		}
		// IDs are global; preserve even inconsistent historical references without revealing their scope.
		if (
			db
				.prepare(
					'SELECT 1 FROM courses WHERE teacher_id=? UNION ALL SELECT 1 FROM memberships WHERE linked_teacher_id=? LIMIT 1'
				)
				.get(id, id)
		) {
			db.exec('COMMIT');
			return 'referenced';
		}
		const result = db
			.prepare('DELETE FROM teachers WHERE academy_id=? AND id=?')
			.run(academyId, id);
		db.exec('COMMIT');
		return result.changes > 0 ? 'ok' : 'missing';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

export function simulationTeacher(academyId: string, id: string) {
	ensureSimulationSeed();
	return getDatabase()
		.prepare('SELECT id, name, subject FROM teachers WHERE academy_id = ? AND id = ?')
		.get(academyId, id) as { id: string; name: string; subject: string | null } | undefined;
}

export function simulationUpdateTeacher(
	academyId: string,
	id: string,
	name: string,
	subject?: string
): boolean {
	ensureSimulationSeed();
	return (
		getDatabase()
			.prepare('UPDATE teachers SET name = ?, subject = ? WHERE academy_id = ? AND id = ?')
			.run(name, subject || null, academyId, id).changes > 0
	);
}

export function simulationCourses(academyId: string, query = '') {
	ensureSimulationSeed();
	return getDatabase()
		.prepare(
			"SELECT c.id,c.name,COALESCE(t.id,'') AS teacherId,COALESCE(t.name,'') AS teacherName FROM courses c LEFT JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=c.academy_id WHERE c.academy_id=? AND (?='' OR c.name LIKE ?) ORDER BY c.name"
		)
		.all(academyId, query, '%' + query + '%') as Array<{
		id: string;
		name: string;
		teacherId: string;
		teacherName: string;
	}>;
}

export function simulationCreateCourse(
	academyId: string,
	name: string,
	teacherId: string
): boolean {
	ensureSimulationSeed();
	return (
		getDatabase()
			.prepare(
				'INSERT INTO courses (id,academy_id,name,teacher_id) SELECT ?,academy_id,?,id FROM teachers WHERE academy_id=? AND id=?'
			)
			.run('course-' + randomUUID(), name, academyId, teacherId).changes > 0
	);
}

export function simulationDeleteCourse(
	academyId: string,
	id: string
): 'ok' | 'missing' | 'referenced' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!db.prepare('SELECT 1 FROM courses WHERE academy_id=? AND id=?').get(academyId, id)) {
			db.exec('COMMIT');
			return 'missing';
		}
		// Global IDs: protect any historical enrollment reference, including inconsistent legacy records.
		if (db.prepare('SELECT 1 FROM enrollments WHERE course_id=? LIMIT 1').get(id)) {
			db.exec('COMMIT');
			return 'referenced';
		}
		const result = db.prepare('DELETE FROM courses WHERE academy_id=? AND id=?').run(academyId, id);
		db.exec('COMMIT');
		return result.changes > 0 ? 'ok' : 'missing';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

export function simulationCourse(academyId: string, id: string) {
	ensureSimulationSeed();
	return getDatabase()
		.prepare(
			"SELECT c.id,c.name,COALESCE(t.id,'') AS teacherId FROM courses c LEFT JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=c.academy_id WHERE c.academy_id=? AND c.id=?"
		)
		.get(academyId, id) as { id: string; name: string; teacherId: string } | undefined;
}

export function simulationUpdateCourse(
	academyId: string,
	id: string,
	name: string,
	teacherId: string
): 'ok' | 'missing' | 'invalid_teacher' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!db.prepare('SELECT 1 FROM courses WHERE academy_id=? AND id=?').get(academyId, id)) {
			db.exec('COMMIT');
			return 'missing';
		}
		if (
			!db.prepare('SELECT 1 FROM teachers WHERE academy_id=? AND id=?').get(academyId, teacherId)
		) {
			db.exec('COMMIT');
			return 'invalid_teacher';
		}
		const result = db
			.prepare('UPDATE courses SET name=?,teacher_id=? WHERE academy_id=? AND id=?')
			.run(name, teacherId, academyId, id);
		db.exec('COMMIT');
		return result.changes > 0 ? 'ok' : 'missing';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

export function simulationEnrollments(academyId: string, studentId = '', courseId = '') {
	ensureSimulationSeed();
	const db = getDatabase();
	const students = db
		.prepare('SELECT id, name FROM students WHERE academy_id = ? ORDER BY name')
		.all(academyId) as Array<{ id: string; name: string }>;
	const courses = db
		.prepare('SELECT id, name FROM courses WHERE academy_id = ? ORDER BY name')
		.all(academyId) as Array<{ id: string; name: string }>;
	const rows = db
		.prepare(
			`SELECT e.id, s.id AS studentId, s.name AS studentName, c.id AS courseId, c.name AS courseName
   FROM enrollments e
   JOIN students s ON s.id = e.student_id AND s.academy_id = e.academy_id
   JOIN courses c ON c.id = e.course_id AND c.academy_id = e.academy_id
   WHERE e.academy_id = ? AND (? = '' OR s.id = ?) AND (? = '' OR c.id = ?)
   ORDER BY e.id DESC`
		)
		.all(academyId, studentId, studentId, courseId, courseId) as Array<{
		id: string;
		studentId: string;
		studentName: string;
		courseId: string;
		courseName: string;
	}>;
	return { students, courses, enrollments: rows };
}

export function simulationCreateEnrollment(
	userId: string,
	academyId: string,
	studentId: string,
	courseId: string
): 'ok' | 'missing-student' | 'missing-course' | 'duplicate' | 'forbidden' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, academyId);
		if (!actor || !['academy_admin', 'office', 'super_admin'].includes(actor.role)) {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		if (
			!db
				.prepare('SELECT id FROM students WHERE academy_id = ? AND id = ?')
				.get(academyId, studentId)
		) {
			db.exec('COMMIT');
			return 'missing-student';
		}
		if (
			!db.prepare('SELECT id FROM courses WHERE academy_id = ? AND id = ?').get(academyId, courseId)
		) {
			db.exec('COMMIT');
			return 'missing-course';
		}
		if (
			db
				.prepare(
					'SELECT id FROM enrollments WHERE academy_id = ? AND student_id = ? AND course_id = ?'
				)
				.get(academyId, studentId, courseId)
		) {
			db.exec('COMMIT');
			return 'duplicate';
		}
		// Existing enrollment rows carry no creation date. Do not manufacture a historical first date.
		const prior = db
			.prepare('SELECT 1 FROM enrollments WHERE academy_id=? AND student_id=? LIMIT 1')
			.get(academyId, studentId);
		db.prepare(
			'INSERT INTO enrollments (id, academy_id, student_id, course_id) VALUES (?, ?, ?, ?)'
		).run(`enrollment-${randomUUID()}`, academyId, studentId, courseId);
		if (!prior) {
			const converted = db
				.prepare("SELECT id FROM leads WHERE academy_id=? AND student_id=? AND status='converted'")
				.all(academyId, studentId);
			// Multiple converted Leads for one Student are ambiguous legacy linkage.
			if (converted.length === 1)
				db.prepare(
					"UPDATE leads SET enrolled_at=? WHERE id=? AND academy_id=? AND student_id=? AND status='converted' AND enrolled_at IS NULL"
				).run(new Date().toISOString(), String(converted[0].id), academyId, studentId);
		}
		db.exec('COMMIT');
		return 'ok';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

export function simulationDeleteEnrollment(
	academyId: string,
	id: string
): 'ok' | 'missing' | 'referenced' {
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		// A corrupt legacy association must not become a reachable directory record.
		if (
			!db
				.prepare(
					`SELECT 1 FROM enrollments e
   JOIN students s ON s.id=e.student_id AND s.academy_id=e.academy_id
   JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id
   WHERE e.academy_id=? AND e.id=?`
				)
				.get(academyId, id)
		) {
			db.exec('COMMIT');
			return 'missing';
		}
		// IDs are global. Protect even inconsistent cross-academy invoice references.
		if (
			db
				.prepare(
					`SELECT 1 FROM invoices WHERE enrollment_id=?
   UNION ALL SELECT 1 FROM attendance WHERE enrollment_id=?
   UNION ALL SELECT 1 FROM makeup_sessions WHERE enrollment_id=? LIMIT 1`
				)
				.get(id, id, id)
		) {
			db.exec('COMMIT');
			return 'referenced';
		}
		const result = db
			.prepare('DELETE FROM enrollments WHERE academy_id=? AND id=?')
			.run(academyId, id);
		db.exec('COMMIT');
		return result.changes > 0 ? 'ok' : 'missing';
	} catch (e) {
		db.exec('ROLLBACK');
		throw e;
	}
}

type LocalInviteRole = 'office' | 'teacher' | 'parent';
export type LocalInviteRow = {
	id: string;
	email: string | null;
	phone: string | null;
	role: LocalInviteRole;
	linkedTeacherId: string | null;
	linkedTeacherName: string | null;
	createdAt: string;
	expiresAt: string;
	status: 'local_only';
	expired: boolean;
};

/** Form context only, not an authorization credential. Membership is rechecked inside the write. */
function localInviteScope(actor: SimulationMembership): string {
	return createHash('sha256')
		.update(JSON.stringify(['local-invite', actor.id, actor.academyId, actor.role]))
		.digest('hex');
}

function readLocalInvites(db: DatabaseSync, academyId: string): LocalInviteRow[] {
	const rows = db
		.prepare(
			"SELECT i.id,i.email,i.phone,i.role,t.id AS linkedTeacherId,t.name AS linkedTeacherName,i.created_at AS createdAt,i.expires_at AS expiresAt,i.status FROM local_academy_invites i LEFT JOIN teachers t ON i.role='teacher' AND t.id=i.linked_teacher_id AND t.academy_id=i.academy_id WHERE i.academy_id=? AND i.status='local_only' AND i.role IN ('office','teacher','parent') ORDER BY i.created_at DESC,i.id"
		)
		.all(academyId) as Omit<LocalInviteRow, 'expired'>[];
	return rows.map((row) => ({
		...row,
		expired: !Number.isFinite(Date.parse(row.expiresAt)) || Date.parse(row.expiresAt) <= Date.now()
	}));
}

/** Persist local-only metadata; no acceptance credential, account mutation or delivery. */
export function simulationCreateLocalInvite(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	formData: FormData
): 'ok' | 'forbidden' | 'invalid' | 'conflict' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const create = () => {
			const actor = userId && selected ? selectedSimulationMembership(userId, selected) : null;
			if (!actor || actor.role !== 'academy_admin' || expectedRole !== actor.role)
				return 'forbidden' as const;
			const fields = new Map<string, string>();
			for (const [key, value] of formData) {
				if (
					!['role', 'email', 'phone', 'linkedTeacherId', 'inviteScope'].includes(key) ||
					fields.has(key) ||
					typeof value !== 'string' ||
					[...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
				)
					return 'invalid' as const;
				fields.set(key, value);
			}
			const scope = fields.get('inviteScope') ?? '';
			const role = fields.get('role')?.trim();
			if (
				!/^[a-f0-9]{64}$/.test(scope) ||
				(role !== 'office' && role !== 'teacher' && role !== 'parent')
			)
				return 'invalid' as const;
			if (scope !== localInviteScope(actor)) return 'conflict' as const;
			const channel = validateInviteChannelFields(
				role,
				fields.get('email') ?? '',
				fields.get('phone') ?? ''
			);
			if (!channel.ok) return 'invalid' as const;
			const teacherId = fields.get('linkedTeacherId')?.trim() || null;
			if (
				teacherId &&
				(role !== 'teacher' ||
					!/^[A-Za-z0-9_-]{1,256}$/.test(teacherId) ||
					!db
						.prepare('SELECT 1 FROM teachers WHERE academy_id=? AND id=?')
						.get(actor.academyId, teacherId) ||
					db
						.prepare('SELECT 1 FROM memberships WHERE academy_id=? AND linked_teacher_id=?')
						.get(actor.academyId, teacherId))
			)
				return 'invalid' as const;
			const email = channel.fields.email ?? null;
			const phone = channel.fields.phone ?? null;
			const now = new Date();
			const prior = db
				.prepare(
					'SELECT id,expires_at,role FROM local_academy_invites WHERE academy_id=? AND (email=? OR phone=?)'
				)
				.get(actor.academyId, email, phone) as
				| { id: string; expires_at: string; role: string }
				| undefined;
			if (prior) {
				const expiry = Date.parse(prior.expires_at);
				if (prior.role === 'academy_admin' || !Number.isFinite(expiry) || expiry > now.getTime())
					return 'conflict' as const;
				db.prepare('DELETE FROM local_academy_invites WHERE academy_id=? AND id=?').run(
					actor.academyId,
					prior.id
				);
			}
			db.prepare(
				"INSERT INTO local_academy_invites(id,academy_id,email,phone,role,linked_teacher_id,created_by_user_id,created_at,expires_at,status) VALUES (?,?,?,?,?,?,?,?,?,'local_only')"
			).run(
				randomUUID(),
				actor.academyId,
				email,
				phone,
				role,
				teacherId,
				actor.id,
				now.toISOString(),
				defaultInviteExpiresAt().toISOString()
			);
			return 'ok' as const;
		};
		const result = create();
		db.exec(result === 'ok' ? 'COMMIT' : 'ROLLBACK');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

/** Existing member-directory access: selected academy admin, or the previously admitted demo super-admin. */
export function simulationSettingsData(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole
) {
	if (!userId || !selected) return null;
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (
			!actor ||
			actor.role !== expectedRole ||
			!(
				actor.role === 'academy_admin' ||
				(actor.role === 'super_admin' && actor.academyId === 'academy-demo')
			)
		)
			return null;
		const rows = db
			.prepare(
				`
   SELECT m.user_id AS userId,m.role,
    t.id AS linkedTeacherId,t.name AS linkedTeacherName
   FROM memberships m
   LEFT JOIN teachers t ON m.role='teacher' AND t.id=m.linked_teacher_id AND t.academy_id=m.academy_id
   WHERE m.academy_id=? AND m.role IN ('academy_admin','office','parent','super_admin','teacher')
   ORDER BY m.role,m.user_id
  `
			)
			.all(actor.academyId) as {
			userId: string;
			role: SimulationRole;
			linkedTeacherId: string | null;
			linkedTeacherName: string | null;
		}[];
		const teacherOptions = db
			.prepare('SELECT id,name,subject FROM teachers WHERE academy_id=? ORDER BY name,id')
			.all(actor.academyId) as { id: string; name: string; subject: string | null }[];
		return {
			academyIdHex: actor.academyId,
			academyName: actor.academyName,
			academyStatus: actor.status,
			notice: null as string | null,
			noticeMessage: null as string | null,
			inviteRows: [],
			localInviteRows: readLocalInvites(db, actor.academyId),
			localInviteScope: actor.role === 'academy_admin' ? localInviteScope(actor) : null,
			inviteAcceptOrigin: '',
			teacherOptions,
			rows
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

export function simulationAnnouncements() {
	ensureSimulationSeed();
	return getDatabase()
		.prepare(
			'SELECT id, title, body, created_by_user_id AS createdByUserId, created_at AS createdAt FROM announcements WHERE academy_id = ? ORDER BY created_at DESC LIMIT 20'
		)
		.all('academy-demo') as Array<{
		id: string;
		title: string;
		body: string;
		createdByUserId: string;
		createdAt: string;
	}>;
}

export function simulationCreateAnnouncement(title: string, body: string, userId: string): void {
	ensureSimulationSeed();
	getDatabase()
		.prepare(
			'INSERT INTO announcements (id, academy_id, title, body, created_by_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
		)
		.run(
			`announcement-${randomUUID()}`,
			'academy-demo',
			title,
			body,
			userId,
			new Date().toISOString()
		);
}

export function simulationDeleteAnnouncement(id: string): boolean {
	ensureSimulationSeed();
	return (
		getDatabase()
			.prepare('DELETE FROM announcements WHERE academy_id = ? AND id = ?')
			.run('academy-demo', id).changes > 0
	);
}

type AnnouncementScope = {
	userId: string;
	academyId: string;
	role: SimulationRole;
	linkedTeacherId: string | null;
};
type AnnouncementAudience = { value: string; label: string };
function communicationsMember(scope: AnnouncementScope) {
	if (
		!scope.userId ||
		!scope.academyId ||
		!['academy_admin', 'office'].includes(scope.role) ||
		scope.linkedTeacherId !== null
	)
		return null;
	const member = selectedSimulationMembership(scope.userId, scope.academyId);
	if (
		!member ||
		member.role !== scope.role ||
		member.linkedTeacherId !== null ||
		member.status === 'inactive' ||
		(member.status === 'trial' &&
			member.trialEndsAt !== null &&
			(!Number.isFinite(Date.parse(member.trialEndsAt)) ||
				Date.parse(member.trialEndsAt) < Date.now()))
	)
		return null;
	return member;
}
function communicationsFlag(db: DatabaseSync, academyId: string) {
	const flag = db
		.prepare('SELECT communications_enabled AS enabled FROM academy_flags WHERE academy_id=?')
		.get(academyId) as { enabled: number } | undefined;
	return flag === undefined || flag.enabled === 1;
}
function announcementScopeVersion(scope: AnnouncementScope) {
	return createHash('sha256')
		.update(JSON.stringify([scope.userId, scope.academyId, scope.role]))
		.digest('hex');
}
function announcementOptions(db: DatabaseSync, academyId: string): AnnouncementAudience[] {
	const students = db
		.prepare('SELECT id,name FROM students WHERE academy_id=? ORDER BY name,id')
		.all(academyId) as { id: string; name: string }[];
	const courses = db
		.prepare('SELECT id,name FROM courses WHERE academy_id=? ORDER BY name,id')
		.all(academyId) as { id: string; name: string }[];
	return [
		{ value: 'all', label: '학원 전체 학부모' },
		...students.map((s) => ({ value: 'student:' + s.id, label: '학생: ' + s.name })),
		...courses.map((c) => ({ value: 'course:' + c.id, label: '반: ' + c.name }))
	];
}
export function simulationCommunicationsData(scope: AnnouncementScope) {
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		if (!communicationsMember(scope)) return null;
		const enabled = communicationsFlag(db, scope.academyId);
		const stats = enabled
			? (db
					.prepare(
						`SELECT
						(SELECT COUNT(*) FROM parent_student_links l
						 JOIN students s ON s.id=l.student_id AND s.academy_id=l.academy_id
						 JOIN memberships m ON m.user_id=l.parent_user_id AND m.academy_id=l.academy_id AND m.role='parent'
						 JOIN users u ON u.id=m.user_id WHERE l.academy_id=?) AS parentStudentLinkCount,
						(SELECT COUNT(*) FROM memberships m JOIN users u ON u.id=m.user_id
						 WHERE m.academy_id=? AND m.role='parent') AS parentMembershipCount,
						(SELECT COUNT(*) FROM students WHERE academy_id=?) AS studentCount,
						COUNT(CASE WHEN status='new' THEN 1 END) AS leadNewCount,
						COUNT(CASE WHEN status='waitlisted' THEN 1 END) AS leadWaitlistedCount,
						COUNT(CASE WHEN status='converted' THEN 1 END) AS leadConvertedCount
						FROM leads WHERE academy_id=?`
					)
					.get(scope.academyId, scope.academyId, scope.academyId, scope.academyId) as {
					parentStudentLinkCount: number;
					parentMembershipCount: number;
					studentCount: number;
					leadNewCount: number;
					leadWaitlistedCount: number;
					leadConvertedCount: number;
				})
			: {
					parentStudentLinkCount: 0,
					parentMembershipCount: 0,
					studentCount: 0,
					leadNewCount: 0,
					leadWaitlistedCount: 0,
					leadConvertedCount: 0
				};
		const targetOptions = enabled ? announcementOptions(db, scope.academyId) : [];
		const announcements = enabled
			? (db
					.prepare(
						`SELECT a.id,a.title,a.body,a.created_by_user_id AS createdByUserId,a.created_at AS createdAt,
			CASE WHEN t.target_type='all' AND t.target_id IS NULL THEN 'all' ELSE t.target_type||':'||t.target_id END AS target
			FROM announcements a JOIN announcement_audiences t ON t.announcement_id=a.id AND t.academy_id=a.academy_id
			WHERE a.academy_id=? AND ((t.target_type='all' AND t.target_id IS NULL) OR (t.target_type='student' AND EXISTS(SELECT 1 FROM students s WHERE s.id=t.target_id AND s.academy_id=a.academy_id)) OR (t.target_type='course' AND EXISTS(SELECT 1 FROM courses c WHERE c.id=t.target_id AND c.academy_id=a.academy_id))) ORDER BY a.created_at DESC,a.id LIMIT 20`
					)
					.all(scope.academyId) as {
					id: string;
					title: string;
					body: string;
					createdByUserId: string;
					createdAt: string;
					target: string;
				}[])
			: [];
		return {
			...stats,
			communicationsEnabled: enabled,
			canManageCommunications: enabled,
			scopeVersion: announcementScopeVersion(scope),
			targetOptions,
			announcements
		};
	} finally {
		db.exec('ROLLBACK');
	}
}
export function simulationPublishTargetedAnnouncement(
	scope: AnnouncementScope,
	version: string,
	target: string,
	title: string,
	body: string
): 'ok' | 'denied' | 'stale' | 'invalid' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!communicationsMember(scope) || !communicationsFlag(db, scope.academyId)) return 'denied';
		if (version !== announcementScopeVersion(scope)) return 'stale';
		if (
			!title.trim() ||
			title.length > 120 ||
			!body.trim() ||
			body.length > 4000 ||
			!announcementOptions(db, scope.academyId).some((o) => o.value === target)
		)
			return 'invalid';
		const id = 'announcement-' + randomUUID();
		const kind = target === 'all' ? 'all' : target.slice(0, target.indexOf(':'));
		const targetId = kind === 'all' ? null : target.slice(target.indexOf(':') + 1);
		db.prepare(
			'INSERT INTO announcements (id,academy_id,title,body,created_by_user_id,created_at) VALUES (?,?,?,?,?,?)'
		).run(id, scope.academyId, title.trim(), body.trim(), scope.userId, new Date().toISOString());
		db.prepare(
			'INSERT INTO announcement_audiences (academy_id,announcement_id,target_type,target_id) VALUES (?,?,?,?)'
		).run(scope.academyId, id, kind, targetId);
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}
export function simulationWithdrawTargetedAnnouncement(
	scope: AnnouncementScope,
	version: string,
	id: string
): 'ok' | 'denied' | 'stale' | 'missing' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!communicationsMember(scope) || !communicationsFlag(db, scope.academyId)) return 'denied';
		if (version !== announcementScopeVersion(scope)) return 'stale';
		const row = db
			.prepare(
				'SELECT 1 FROM announcements a JOIN announcement_audiences t ON t.announcement_id=a.id AND t.academy_id=a.academy_id WHERE a.academy_id=? AND a.id=?'
			)
			.get(scope.academyId, id);
		if (!row) return 'missing';
		db.prepare('DELETE FROM announcements WHERE academy_id=? AND id=?').run(scope.academyId, id);
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export type SimulationAttendanceScope = {
	userId: string;
	academyId: string;
	role: SimulationRole;
	linkedTeacherId: string | null;
};

type AttendanceRow = {
	enrollmentId: string;
	studentName: string;
	status: AttendanceStatus;
	reason: string;
};
type AttendanceAuditRow = {
	id: string;
	createdAt: string;
	actorUserId: string;
	studentName: string;
	changeSummary: string;
	reasonHint: string | null;
};

function attendanceStatusValid(status: string): status is AttendanceStatus {
	return status === 'present' || status === 'late' || status === 'absent';
}

function attendanceMember(scope: SimulationAttendanceScope) {
	const member = readSimulationMemberships(scope.userId).find(
		(row) => row.academyId === scope.academyId
	);
	if (
		!member ||
		member.role === 'parent' ||
		member.role !== scope.role ||
		member.linkedTeacherId !== scope.linkedTeacherId
	)
		return null;
	return member;
}

// Attendance is scoped through its enrollment FK-like key; both student and course
// must belong to the same academy. Never infer authority from a requested course ID.
function attendanceData(
	db: DatabaseSync,
	member: SimulationMembership,
	courseId: string,
	sessionDate: string
) {
	const courses = db
		.prepare(
			`SELECT c.id,c.name FROM courses c
   LEFT JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=c.academy_id
   WHERE c.academy_id=? AND (c.teacher_id IS NULL OR t.id IS NOT NULL)
   AND (?=0 OR t.id=?) ORDER BY c.name,c.id`
		)
		.all(member.academyId, member.role === 'teacher' ? 1 : 0, member.linkedTeacherId) as Array<{
		id: string;
		name: string;
	}>;
	const denied = {
		courses: [],
		selectedCourseId: '',
		rows: [] as AttendanceRow[],
		auditTrail: [] as AttendanceAuditRow[],
		dbError: '접근 권한이 없습니다.'
	};
	if (courseId && !courses.some((c) => c.id === courseId)) return denied;
	const selectedCourseId = courseId || courses[0]?.id || '';
	const rows = db
		.prepare(
			`SELECT e.id AS enrollmentId,s.name AS studentName,COALESCE(a.status,'present') AS status,COALESCE(a.reason,'') AS reason
   FROM enrollments e
   JOIN students s ON s.id=e.student_id AND s.academy_id=e.academy_id
   JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id
   LEFT JOIN attendance a ON a.enrollment_id=e.id AND a.session_date=?
   WHERE e.academy_id=? AND e.course_id=? ORDER BY s.name,e.id`
		)
		.all(sessionDate, member.academyId, selectedCourseId) as AttendanceRow[];
	if (rows.some((row) => !attendanceStatusValid(row.status)))
		return { ...denied, dbError: '출결 데이터가 올바르지 않습니다.' };
	const audit = db
		.prepare(
			`SELECT a.id,a.created_at AS createdAt,a.actor_user_id AS actorUserId,s.name AS studentName,
   a.previous_status AS previousStatus,a.previous_reason AS previousReason,a.new_status AS newStatus,a.new_reason AS newReason
   FROM attendance_audit a
   JOIN enrollments e ON e.id=a.enrollment_id AND e.academy_id=a.academy_id AND e.course_id=a.course_id
   JOIN students s ON s.id=e.student_id AND s.academy_id=e.academy_id
   WHERE a.academy_id=? AND a.course_id=? AND a.session_date=?
   ORDER BY a.created_at DESC,a.rowid DESC LIMIT 80`
		)
		.all(member.academyId, selectedCourseId, sessionDate) as Array<{
		id: string;
		createdAt: string;
		actorUserId: string;
		studentName: string;
		previousStatus: AttendanceStatus;
		previousReason: string;
		newStatus: AttendanceStatus;
		newReason: string;
	}>;
	const auditTrail: AttendanceAuditRow[] = audit
		.filter((a) => attendanceStatusValid(a.previousStatus) && attendanceStatusValid(a.newStatus))
		.map((a) => ({
			id: a.id,
			createdAt: a.createdAt,
			actorUserId: a.actorUserId,
			studentName: a.studentName,
			changeSummary:
				attendanceStatusLabelKo(a.previousStatus) + '→' + attendanceStatusLabelKo(a.newStatus),
			reasonHint:
				a.previousReason || a.newReason
					? '[' + (a.previousReason || '—') + ']→[' + (a.newReason || '—') + ']'
					: null
		}));
	return { courses, selectedCourseId, rows, auditTrail, dbError: null as string | null };
}

export function simulationAttendanceData(
	scope: SimulationAttendanceScope,
	courseId: string,
	sessionDate: string
) {
	if (!isYmdSeoulCalendarDate(sessionDate)) return null;
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const member = attendanceMember(scope);
		const result = member ? attendanceData(db, member, courseId, sessionDate) : null;
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationSaveAttendance(
	scope: SimulationAttendanceScope,
	courseId: string,
	sessionDate: string,
	data: FormData
): 'ok' | 'forbidden' | 'invalid' {
	if (!courseId || !isYmdSeoulCalendarDate(sessionDate)) return 'invalid';
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const member = attendanceMember(scope);
		const current = member ? attendanceData(db, member, courseId, sessionDate) : null;
		if (!member || !current || !current.selectedCourseId || current.dbError) {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		const allowed = new Set(['courseId', 'sessionDate']);
		for (const row of current.rows) {
			allowed.add('status_' + row.enrollmentId);
			allowed.add('reason_' + row.enrollmentId);
		}
		if (
			!current.rows.length ||
			[...data.entries()].some(
				([key, value]) =>
					!allowed.has(key) || typeof value !== 'string' || data.getAll(key).length !== 1
			)
		) {
			db.exec('ROLLBACK');
			return 'invalid';
		}
		const values: Array<{ row: AttendanceRow; status: AttendanceStatus; reason: string }> = [];
		for (const row of current.rows) {
			const status = String(data.get('status_' + row.enrollmentId) ?? '').trim();
			const reason = String(data.get('reason_' + row.enrollmentId) ?? '').trim();
			if (!attendanceStatusValid(status) || reason.length > 500) {
				db.exec('ROLLBACK');
				return 'invalid';
			}
			values.push({ row, status, reason: normalizeAttendanceReasonForStore(status, reason) });
		}
		const upsert = db.prepare(
			'INSERT INTO attendance (enrollment_id, session_date, status, reason) VALUES (?, ?, ?, ?) ON CONFLICT(enrollment_id, session_date) DO UPDATE SET status = excluded.status, reason = excluded.reason'
		);
		const audit = db.prepare(
			'INSERT INTO attendance_audit(id,academy_id,course_id,enrollment_id,session_date,actor_user_id,previous_status,previous_reason,new_status,new_reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
		);
		for (const { row, status, reason } of values) {
			const previous = {
				status: row.status,
				reason: normalizeAttendanceReasonForStore(row.status, row.reason)
			};
			upsert.run(row.enrollmentId, sessionDate, status, reason || null);
			if (shouldLogAttendanceChange(previous, { status, reason })) {
				audit.run(
					randomUUID(),
					member.academyId,
					courseId,
					row.enrollmentId,
					sessionDate,
					member.id,
					previous.status,
					previous.reason,
					status,
					reason,
					new Date().toISOString()
				);
			}
		}
		db.exec('COMMIT');
		return 'ok';
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export type SimulationMakeupScope = SimulationAttendanceScope;

// A makeup session inherits its academy through the enrollment. Require the
// student, course and assigned teacher (if present) to agree with that academy.
const makeupEnrollmentJoins = `
 JOIN students s ON s.id=e.student_id AND s.academy_id=e.academy_id
 JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id
 LEFT JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=c.academy_id
`;
const makeupEnrollmentPredicate = `
 e.academy_id=? AND (c.teacher_id IS NULL OR t.id IS NOT NULL)
 AND (?=0 OR t.id=?)
`;

function makeupScopeParams(member: SimulationMembership): [string, number, string | null] {
	return [member.academyId, member.role === 'teacher' ? 1 : 0, member.linkedTeacherId];
}

function makeupEnrollmentAllowed(
	db: DatabaseSync,
	member: SimulationMembership,
	enrollmentId: string
): boolean {
	return Boolean(
		db
			.prepare(
				`SELECT 1 FROM enrollments e ${makeupEnrollmentJoins}
 WHERE ${makeupEnrollmentPredicate} AND e.id=?`
			)
			.get(...makeupScopeParams(member), enrollmentId)
	);
}

function makeupMember(scope: SimulationMakeupScope | null | undefined) {
	return scope?.userId && scope.academyId ? attendanceMember(scope) : null;
}

function countScopedMakeups(
	db: DatabaseSync,
	params: ReturnType<typeof makeupScopeParams>
): number {
	return (
		db
			.prepare(
				`SELECT COUNT(*) AS count FROM makeup_sessions m
		JOIN enrollments e ON e.id=m.enrollment_id ${makeupEnrollmentJoins}
		WHERE ${makeupEnrollmentPredicate}`
			)
			.get(...params) as { count: number }
	).count;
}

// The dashboard uses the same persisted membership and enrollment scope as attendance/makeup.
export function simulationTeacherDashboard(scope: SimulationAttendanceScope) {
	if (!scope.userId || !scope.academyId || scope.role !== 'teacher') return null;
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const member = attendanceMember(scope);
		if (!member || member.role !== 'teacher') return null;
		const params = makeupScopeParams(member);
		const courses = db
			.prepare(
				`SELECT COUNT(*) AS count FROM courses c
			JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=c.academy_id
			WHERE c.academy_id=? AND t.id=?`
			)
			.get(member.academyId, member.linkedTeacherId) as { count: number };
		const enrollment = db
			.prepare(
				`SELECT COUNT(DISTINCT s.id) AS studentCount,COUNT(*) AS enrollmentCount
			FROM enrollments e ${makeupEnrollmentJoins} WHERE ${makeupEnrollmentPredicate}`
			)
			.get(...params) as { studentCount: number; enrollmentCount: number };
		return {
			...enrollment,
			courseCount: courses.count,
			makeupSessionCount: countScopedMakeups(db, params)
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

export function simulationMakeupData(courseId: string, scope: SimulationMakeupScope) {
	const denied = {
		rows: [],
		courses: [],
		courseFilterId: courseId,
		enrollmentOptions: [],
		dbError: '접근 권한이 없습니다.'
	};
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const member = makeupMember(scope);
		if (!member) {
			db.exec('COMMIT');
			return null;
		}
		const params = makeupScopeParams(member);
		const courses = db
			.prepare(
				`SELECT c.id,c.name FROM courses c
   LEFT JOIN teachers t ON t.id=c.teacher_id AND t.academy_id=c.academy_id
   WHERE c.academy_id=? AND (c.teacher_id IS NULL OR t.id IS NOT NULL)
   AND (?=0 OR t.id=?) ORDER BY c.name,c.id`
			)
			.all(...params) as Array<{ id: string; name: string }>;
		if (courseId && !courses.some((c) => c.id === courseId)) {
			db.exec('COMMIT');
			return denied;
		}
		const enrollmentOptions = db
			.prepare(
				`SELECT e.id AS id,s.name||' · '||c.name AS label
   FROM enrollments e ${makeupEnrollmentJoins}
   WHERE ${makeupEnrollmentPredicate} AND (?='' OR e.course_id=?) ORDER BY label,e.id`
			)
			.all(...params, courseId, courseId) as Array<{ id: string; label: string }>;
		const rows = db
			.prepare(
				`SELECT m.id,m.session_date AS sessionDate,m.session_time AS sessionTime,
   m.description,s.name AS studentName,c.name AS courseName
   FROM makeup_sessions m JOIN enrollments e ON e.id=m.enrollment_id ${makeupEnrollmentJoins}
   WHERE ${makeupEnrollmentPredicate} AND (?='' OR e.course_id=?)
   ORDER BY m.session_date DESC,m.session_time DESC,m.id`
			)
			.all(...params, courseId, courseId) as Array<{
			id: string;
			sessionDate: string;
			sessionTime: string | null;
			description: string;
			studentName: string;
			courseName: string;
		}>;
		db.exec('COMMIT');
		return {
			rows,
			courses,
			courseFilterId: courseId,
			enrollmentOptions,
			dbError: null as string | null
		};
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationCreateMakeup(
	scope: SimulationMakeupScope,
	enrollmentId: string,
	sessionDate: string,
	sessionTime: string,
	description: string
): 'created' | 'forbidden' | 'invalid' {
	sessionTime = sessionTime.trim();
	description = description.trim();
	const time = sessionTime.match(/^(\d{1,2}):(\d{2})$/);
	if (
		!enrollmentId ||
		!isYmdSeoulCalendarDate(sessionDate) ||
		!description ||
		description.length > 2000 ||
		(sessionTime && (!time || Number(time[1]) > 23 || Number(time[2]) > 59))
	)
		return 'invalid';
	ensureSimulationSeed();
	const db = getDatabase();
	// Serialize persisted membership and relationship checks with the insert.
	db.exec('BEGIN IMMEDIATE');
	try {
		const member = makeupMember(scope);
		if (!member || !makeupEnrollmentAllowed(db, member, enrollmentId)) {
			db.exec('COMMIT');
			return 'forbidden';
		}
		db.prepare(
			'INSERT INTO makeup_sessions (id,enrollment_id,session_date,session_time,description) VALUES (?,?,?,?,?)'
		).run(`makeup-${randomUUID()}`, enrollmentId, sessionDate, sessionTime || null, description);
		db.exec('COMMIT');
		return 'created';
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationDeleteMakeup(
	id: string,
	scope: SimulationMakeupScope | null
): 'deleted' | 'forbidden' | 'not_found' {
	ensureSimulationSeed();
	const db = getDatabase();
	// BEGIN IMMEDIATE retains the previous delete's TOCTOU protection: no
	// concurrent membership, enrollment or assignment writer can interleave.
	db.exec('BEGIN IMMEDIATE');
	try {
		const member = makeupMember(scope);
		if (!member) {
			db.exec('COMMIT');
			return 'forbidden';
		}
		const row = db
			.prepare(
				`SELECT m.enrollment_id AS enrollmentId FROM makeup_sessions m
   JOIN enrollments e ON e.id=m.enrollment_id WHERE m.id=? AND e.academy_id=?`
			)
			.get(id, member.academyId) as { enrollmentId: string } | undefined;
		// A foreign or absent ID must remain indistinguishable.
		if (!row) {
			db.exec('COMMIT');
			return 'not_found';
		}
		if (!makeupEnrollmentAllowed(db, member, row.enrollmentId)) {
			db.exec('COMMIT');
			return 'forbidden';
		}
		const deleted = db
			.prepare('DELETE FROM makeup_sessions WHERE id=? AND enrollment_id=?')
			.run(id, row.enrollmentId).changes;
		db.exec('COMMIT');
		return deleted > 0 ? 'deleted' : 'not_found';
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

type SimulationLeadRow = {
	id: string;
	studentName: string;
	guardianName: string;
	phone: string;
	memo: string | null;
	closeReason: string | null;
	source: 'web' | 'staff';
	status: 'new' | 'contacted' | 'waitlisted' | 'converted' | 'closed';
	studentIdHex: string | null;
	convertedAt: string | null;
	enrolledAt: string | null;
	enrollmentDateUnknown: boolean;
	createdAt: string;
};

function selectedLeadStaff(userId: string, selected: string | null | undefined) {
	if (!userId || !selected) return null;
	const actor = selectedSimulationMembership(userId, selected);
	return actor && ['academy_admin', 'office'].includes(actor.role) ? actor : null;
}

export const SIMULATION_ORDINARY_LEAD_STATUSES = [
	'new',
	'contacted',
	'waitlisted',
	'closed'
] as const;
type OrdinaryLeadStatus = (typeof SIMULATION_ORDINARY_LEAD_STATUSES)[number];
type ScopedLeadRow = Omit<SimulationLeadRow, 'enrollmentDateUnknown'> & {
	linkedStudentId: string | null;
	hasEnrollment: number;
};

const scopedLeadSelect = `
	SELECT l.id, l.student_name AS studentName, l.guardian_name AS guardianName,
	l.phone, l.memo, l.close_reason AS closeReason, l.source, l.status, s.id AS studentIdHex,
	l.student_id AS linkedStudentId, l.converted_at AS convertedAt, l.enrolled_at AS enrolledAt, l.created_at AS createdAt,
	EXISTS(SELECT 1 FROM enrollments e WHERE e.academy_id=l.academy_id AND e.student_id=s.id) AS hasEnrollment
	FROM leads l LEFT JOIN students s ON s.id=l.student_id AND s.academy_id=l.academy_id
	WHERE l.academy_id=?`;

function ordinaryLeadStatus(status: string): status is OrdinaryLeadStatus {
	return SIMULATION_ORDINARY_LEAD_STATUSES.includes(status as OrdinaryLeadStatus);
}

function validScopedLeadId(id: string) {
	return /^[A-Za-z0-9_-]{1,256}$/.test(id);
}

function readableLead(row: ScopedLeadRow) {
	return (
		validScopedLeadId(row.id) &&
		(ordinaryLeadStatus(row.status) || row.status === 'converted') &&
		(row.linkedStudentId === null ? row.status !== 'converted' : row.studentIdHex !== null)
	);
}

function publicLead(row: ScopedLeadRow): SimulationLeadRow {
	const { linkedStudentId, hasEnrollment, ...lead } = row;
	void linkedStudentId;
	const converted = lead.status === 'converted';
	const enrolledAt =
		converted &&
		lead.studentIdHex &&
		lead.enrolledAt &&
		Number.isFinite(Date.parse(lead.enrolledAt))
			? lead.enrolledAt
			: null;
	return {
		...lead,
		closeReason:
			readableLead(row) &&
			lead.status === 'closed' &&
			lead.closeReason &&
			validLeadText(lead.closeReason, 200, false)
				? lead.closeReason
				: null,
		enrolledAt,
		enrollmentDateUnknown:
			converted &&
			enrolledAt === null &&
			(!lead.studentIdHex || Boolean(hasEnrollment) || lead.enrolledAt !== null)
	};
}

/** Snapshot guard, not a credential: actual membership is always checked separately. */
function leadStatusScope(actor: SimulationMembership, row: ScopedLeadRow): string | null {
	if (
		!readableLead(row) ||
		!ordinaryLeadStatus(row.status) ||
		row.linkedStudentId !== null ||
		row.convertedAt !== null ||
		row.enrolledAt !== null
	)
		return null;
	return createHash('sha256')
		.update(
			JSON.stringify([
				actor.id,
				actor.academyId,
				actor.role,
				row.id,
				row.status,
				row.createdAt,
				row.closeReason
			])
		)
		.digest('hex');
}

/** Memo snapshot guard; persisted membership and readability are checked separately. */
function leadMemoScope(actor: SimulationMembership, row: ScopedLeadRow): string {
	return createHash('sha256')
		.update(
			JSON.stringify([
				'lead-memo',
				actor.id,
				actor.academyId,
				actor.role,
				row.id,
				row.createdAt,
				row.memo
			])
		)
		.digest('hex');
}

function scopedLead(db: DatabaseSync, academyId: string, id: string) {
	return db.prepare(scopedLeadSelect + ' AND l.id=?').get(academyId, id) as
		| ScopedLeadRow
		| undefined;
}

export function simulationLeadDetail(
	userId: string,
	selected: string | null | undefined,
	id: string
) {
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const actor = selectedLeadStaff(userId, selected);
		if (!actor) return { status: 'forbidden' as const };
		const row = validScopedLeadId(id) ? scopedLead(db, actor.academyId, id) : undefined;
		if (!row || !readableLead(row)) return { status: 'missing' as const };
		return {
			status: 'ok' as const,
			lead: publicLead(row),
			statusScope: leadStatusScope(actor, row),
			memoScope: leadMemoScope(actor, row),
			conversionScope: leadConversionScope(actor, row)
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

/** Read the selected academy and its persisted authorization in one snapshot. */
export function simulationLeads(
	userId: string,
	selected: string | null | undefined,
	statusFilter = ''
) {
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const actor = selectedLeadStaff(userId, selected);
		if (!actor) return null;
		const rows = db
			.prepare(
				scopedLeadSelect + " AND (?='' OR l.status=?) ORDER BY l.created_at DESC,l.id LIMIT 200"
			)
			.all(actor.academyId, statusFilter, statusFilter) as ScopedLeadRow[];
		return {
			academyId: actor.academyId,
			leads: rows.map(publicLead),
			statusForms: Object.fromEntries(rows.map((row) => [row.id, leadStatusScope(actor, row)])),
			conversionForms: Object.fromEntries(
				rows.map((row) => [row.id, leadConversionScope(actor, row)])
			),
			detailIds: rows.filter(readableLead).map((row) => row.id)
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

function validLeadText(value: string, max: number, required: boolean) {
	return (
		typeof value === 'string' &&
		value === value.trim() &&
		value.length <= max &&
		(!required || value.length > 0) &&
		Array.from(value).every((ch) => {
			const code = ch.charCodeAt(0);
			return code >= 32 && (code < 127 || code > 159);
		})
	);
}

/** Only public identity fields; no actor-selected academy or demo fallback. */
export function simulationPublicApplyAcademy(academyId: string) {
	if (!validScopedLeadId(academyId)) return null;
	return (
		(getDatabase()
			.prepare(
				"SELECT id AS academyId,name AS academyName FROM academies WHERE id=? AND status IN ('active','trial')"
			)
			.get(academyId) as { academyId: string; academyName: string } | undefined) ?? null
	);
}

/** Public application: recheck eligibility in the same transaction as the single Lead insert. */
export function simulationCreatePublicLead(
	academyId: string,
	studentName: string,
	guardianName: string,
	phone: string,
	memo: string
): 'ok' | 'missing' | 'invalid' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		if (!simulationPublicApplyAcademy(academyId)) {
			db.exec('ROLLBACK');
			return 'missing';
		}
		if (
			!validLeadText(studentName, 120, true) ||
			!validLeadText(guardianName, 120, true) ||
			!/^010[0-9]{8}$/.test(phone) ||
			!validLeadText(memo, 500, false)
		) {
			db.exec('ROLLBACK');
			return 'invalid';
		}
		db.prepare(
			"INSERT INTO leads (id,academy_id,student_name,guardian_name,phone,memo,source,status,created_at) VALUES (?,?,?,?,?,?,'web','new',?)"
		).run(
			`lead-${randomUUID()}`,
			academyId,
			studentName,
			guardianName,
			phone,
			memo || null,
			new Date().toISOString()
		);
		db.exec('COMMIT');
		return 'ok';
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

/** Registration only, not student conversion or enrollment. */
export function simulationCreateLead(
	userId: string,
	selected: string | null | undefined,
	studentName: string,
	guardianName: string,
	phone: string,
	memo: string
): 'ok' | 'forbidden' | 'invalid' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedLeadStaff(userId, selected);
		if (!actor) {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		if (
			!validLeadText(studentName, 120, true) ||
			!validLeadText(guardianName, 120, true) ||
			!/^010[0-9]{8}$/.test(phone) ||
			!validLeadText(memo, 500, false)
		) {
			db.exec('ROLLBACK');
			return 'invalid';
		}
		db.prepare(
			'INSERT INTO leads (id, academy_id, student_name, guardian_name, phone, memo, source, status, created_at, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
		).run(
			`lead-${randomUUID()}`,
			actor.academyId,
			studentName,
			guardianName,
			phone,
			memo || null,
			'staff',
			'new',
			new Date().toISOString(),
			actor.id
		);
		db.exec('COMMIT');
		return 'ok';
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

/** Memo only: retain every other field, including valid closed and converted history. */
export function simulationUpdateLeadMemo(
	userId: string,
	selected: string | null | undefined,
	id: string,
	scope: string,
	memo: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const update = () => {
			const actor = selectedLeadStaff(userId, selected);
			if (!actor) return 'forbidden' as const;
			if (
				!validScopedLeadId(id) ||
				!/^[a-f0-9]{64}$/.test(scope) ||
				!validLeadText(memo, 500, false)
			)
				return 'invalid' as const;
			const row = scopedLead(db, actor.academyId, id);
			if (!row || !readableLead(row)) return 'missing' as const;
			if (leadMemoScope(actor, row) !== scope) return 'conflict' as const;
			const result = db
				.prepare('UPDATE leads SET memo=? WHERE academy_id=? AND id=? AND memo IS ?')
				.run(memo || null, actor.academyId, id, row.memo);
			return result.changes === 1 ? ('ok' as const) : ('conflict' as const);
		};
		const result = update();
		db.exec(result === 'ok' ? 'COMMIT' : 'ROLLBACK');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationUpdateLeadStatus(
	userId: string,
	selected: string | null | undefined,
	id: string,
	status: string,
	scope: string,
	closeReason: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedLeadStaff(userId, selected);
		if (!actor) {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		if (
			!ordinaryLeadStatus(status) ||
			!/^[a-f0-9]{64}$/.test(scope) ||
			!validScopedLeadId(id) ||
			!validLeadText(closeReason, 200, false)
		) {
			db.exec('ROLLBACK');
			return 'invalid';
		}
		const row = scopedLead(db, actor.academyId, id);
		if (!row || !readableLead(row)) {
			db.exec('ROLLBACK');
			return 'missing';
		}
		if (leadStatusScope(actor, row) !== scope) {
			db.exec('ROLLBACK');
			return 'conflict';
		}
		const result = db
			.prepare(
				'UPDATE leads SET status=?, close_reason=? WHERE academy_id=? AND id=? AND status=? AND close_reason IS ? AND student_id IS NULL AND converted_at IS NULL AND enrolled_at IS NULL'
			)
			.run(
				status,
				status === 'closed' ? closeReason || null : null,
				actor.academyId,
				id,
				row.status,
				row.closeReason
			);
		if (result.changes !== 1) {
			db.exec('ROLLBACK');
			return 'conflict';
		}
		db.exec('COMMIT');
		return 'ok';
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

const CONVERTIBLE_LEAD_STATUSES = ['new', 'contacted', 'waitlisted'] as const;

function validConversionFields(row: ScopedLeadRow) {
	return (
		validLeadText(row.studentName, 120, true) &&
		validLeadText(row.guardianName, 120, true) &&
		/^010[0-9]{8}$/.test(row.phone) &&
		(row.source === 'web' || row.source === 'staff')
	);
}

/** Snapshot guard for the fields copied to the Student, not an authorization credential. */
function leadConversionDigest(actor: SimulationMembership, row: ScopedLeadRow, status: string) {
	return createHash('sha256')
		.update(
			JSON.stringify([
				'lead-conversion',
				actor.id,
				actor.academyId,
				actor.role,
				row.id,
				status,
				row.createdAt,
				row.studentName,
				row.guardianName,
				row.phone,
				row.source
			])
		)
		.digest('hex');
}

function leadConversionScope(actor: SimulationMembership, row: ScopedLeadRow): string | null {
	if (
		!readableLead(row) ||
		row.linkedStudentId !== null ||
		row.convertedAt !== null ||
		row.enrolledAt !== null ||
		!CONVERTIBLE_LEAD_STATUSES.some((status) => status === row.status) ||
		!validConversionFields(row)
	)
		return null;
	return leadConversionDigest(actor, row, row.status);
}

export function simulationConvertLead(
	userId: string,
	selected: string | null | undefined,
	id: string,
	scope: string
):
	| { status: 'ok'; studentId: string }
	| { status: 'forbidden' | 'invalid' | 'missing' | 'conflict' } {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedLeadStaff(userId, selected);
		if (!actor) {
			db.exec('ROLLBACK');
			return { status: 'forbidden' };
		}
		if (!validScopedLeadId(id) || !/^[a-f0-9]{64}$/.test(scope)) {
			db.exec('ROLLBACK');
			return { status: 'invalid' };
		}
		const row = scopedLead(db, actor.academyId, id);
		if (!row || !readableLead(row)) {
			db.exec('ROLLBACK');
			return { status: 'missing' };
		}
		// A completed, valid same-tenant conversion may answer a retry without any write.
		// The old status is not retained; matching an eligible prior snapshot only authorizes
		// this read-only result, never another conversion or alteration of historical records.
		if (
			row.status === 'converted' &&
			row.studentIdHex &&
			row.convertedAt &&
			Number.isFinite(Date.parse(row.convertedAt)) &&
			validConversionFields(row) &&
			CONVERTIBLE_LEAD_STATUSES.some((status) => leadConversionDigest(actor, row, status) === scope)
		) {
			db.exec('ROLLBACK');
			return { status: 'ok', studentId: row.studentIdHex };
		}
		if (leadConversionScope(actor, row) !== scope) {
			db.exec('ROLLBACK');
			return { status: 'conflict' };
		}
		const studentId = `student-${randomUUID()}`;
		db.prepare(
			'INSERT INTO students(id,academy_id,name,guardian_name,guardian_phone) VALUES (?,?,?,?,?)'
		).run(studentId, actor.academyId, row.studentName, row.guardianName, row.phone);
		const updated = db
			.prepare(
				'UPDATE leads SET status=?,student_id=?,converted_at=? WHERE academy_id=? AND id=? AND status=? AND student_id IS NULL AND converted_at IS NULL'
			)
			.run('converted', studentId, new Date().toISOString(), actor.academyId, id, row.status);
		if (updated.changes !== 1) {
			db.exec('ROLLBACK');
			return { status: 'conflict' };
		}
		db.exec('COMMIT');
		return { status: 'ok', studentId };
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

// Keep payment history and bank-match provenance even for inconsistent legacy records.
const deletableInvoice = `i.status='open'
	AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id=i.id)
	AND NOT EXISTS (SELECT 1 FROM deposit_matches m WHERE m.invoice_id=i.id)`;

export function simulationPaymentsData(statusFilter = '', academyId = 'academy-demo') {
	ensureSimulationSeed();
	const db = getDatabase();
	const enrollments = db
		.prepare(
			`SELECT e.id, s.name || ' · ' || c.name AS label FROM enrollments e JOIN students s ON s.id = e.student_id AND s.academy_id = e.academy_id JOIN courses c ON c.id = e.course_id AND c.academy_id = e.academy_id WHERE e.academy_id = ? ORDER BY label`
		)
		.all(academyId) as Array<{ id: string; label: string }>;
	const rows = db
		.prepare(
			`SELECT i.id, i.amount_krw AS amountKrw, i.status, (${deletableInvoice}) AS canDelete, i.student_id AS studentId, s.name AS studentName, c.name AS courseName, i.description, i.due_date AS dueDate, CASE WHEN i.status = 'paid' THEN totals.lastPaidAt ELSE NULL END AS paidAt, COALESCE(totals.received,0) AS receivedKrw, CASE WHEN i.status = 'paid' THEN 0 ELSE MAX(0,i.amount_krw - COALESCE(totals.received,0)) END AS remainingKrw FROM invoices i JOIN students s ON s.id = i.student_id AND s.academy_id = i.academy_id LEFT JOIN enrollments e ON e.id = i.enrollment_id AND e.academy_id = i.academy_id AND e.student_id = i.student_id LEFT JOIN courses c ON c.id = e.course_id AND c.academy_id = i.academy_id LEFT JOIN (SELECT academy_id, invoice_id, SUM(amount_krw) AS received, MAX(paid_at) AS lastPaidAt FROM payments GROUP BY academy_id,invoice_id) totals ON totals.academy_id = i.academy_id AND totals.invoice_id = i.id WHERE i.academy_id = ? AND (? = '' OR i.status = ?) ORDER BY i.id DESC`
		)
		.all(academyId, statusFilter, statusFilter) as Array<{
		id: string;
		amountKrw: number;
		receivedKrw: number;
		remainingKrw: number;
		status: 'open' | 'paid';
		canDelete: number;
		studentId: string;
		studentName: string;
		courseName: string;
		description: string;
		dueDate: string | null;
		paidAt: string | null;
	}>;
	const matchingLines = rows.filter((r) => r.status === 'open' && r.receivedKrw === 0);
	const pendingDeposits = db
		.prepare(
			'SELECT id, amount_krw AS amountKrw, deposited_at AS depositedAt, memo, external_ref AS externalRef FROM deposits WHERE academy_id = ? AND status = ? ORDER BY deposited_at DESC'
		)
		.all(academyId, 'unmatched') as Array<{
		id: string;
		amountKrw: number;
		depositedAt: string;
		memo: string | null;
		externalRef: string | null;
	}>;
	// A receipt is historical even when automatic import is disabled. Only a consistent
	// persisted R31 linkage supplies provenance; never infer it from amounts or memo.
	const recentPaymentRows = db
		.prepare(
			`SELECT p.id, p.amount_krw AS amountKrw, p.method, p.paid_at AS paidAt,
				p.recorded_by_user_id AS recordedByUserId, s.name AS studentName, c.name AS courseName,
				i.description, d.external_ref AS externalRef, d.deposited_at AS provenanceDate
			FROM payments p
			JOIN invoices i ON i.id=p.invoice_id AND i.academy_id=p.academy_id
			JOIN students s ON s.id=i.student_id AND s.academy_id=i.academy_id
			LEFT JOIN enrollments e ON e.id=i.enrollment_id AND e.academy_id=i.academy_id AND e.student_id=i.student_id
			LEFT JOIN courses c ON c.id=e.course_id AND c.academy_id=i.academy_id
			LEFT JOIN deposit_matches m ON m.payment_id=p.id AND m.invoice_id=i.id
				AND m.academy_id=p.academy_id AND m.matched_by_user_id=p.recorded_by_user_id
				AND p.method='bank_import' AND i.status='paid' AND i.amount_krw=p.amount_krw
				AND e.student_id=i.student_id AND c.id IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM payments other WHERE other.invoice_id=i.id AND other.id<>p.id)
			LEFT JOIN deposits d ON d.id=m.deposit_id AND d.academy_id=m.academy_id
				AND d.status='matched' AND d.amount_krw=p.amount_krw
				AND NOT EXISTS (SELECT 1 FROM deposits other WHERE other.academy_id=d.academy_id
					AND other.external_ref=d.external_ref AND other.id<>d.id)
			WHERE p.academy_id=? ORDER BY p.paid_at DESC`
		)
		.all(academyId) as Array<{
		id: string;
		amountKrw: number;
		method: string;
		paidAt: string;
		recordedByUserId: string;
		studentName: string;
		courseName: string;
		description: string;
		externalRef: string | null;
		provenanceDate: string | null;
	}>;
	const recentPayments = recentPaymentRows.map(({ provenanceDate, externalRef, ...payment }) => ({
		...payment,
		externalRef:
			validPreviewId(externalRef, 128) &&
			validPreviewAmount(payment.amountKrw) &&
			validPreviewDate(provenanceDate) &&
			new Date(provenanceDate).toISOString() === payment.paidAt
				? externalRef
				: null
	}));
	return { rows, matchingLines, pendingDeposits, recentPayments, enrollments };
}

export type LocalDepositPreviewRow = {
	source: 'stored' | 'stub';
	id: string;
	amountKrw: number | null;
	depositedAt: string | null;
	memo: string | null;
	externalRef: string | null;
	status: 'suggested' | 'ambiguous' | 'unmatched' | 'duplicate' | 'invalid';
	candidateCount: number;
	matchToken: string | null;
	suggestion: {
		invoiceLineId: string;
		confidence: 'high' | 'medium';
		studentName: string;
		courseName: string;
	} | null;
};

function validPreviewId(value: unknown, limit = 256): value is string {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value.length <= limit &&
		value === value.trim() &&
		Array.from(value).every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)
	);
}

function validPreviewAmount(value: unknown): value is number {
	return (
		typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000
	);
}

function validPreviewDate(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	// Existing SQLite manual entry is Seoul noon; existing synthetic feed uses canonical UTC.
	const manual = /^(\d{4}-\d{2}-\d{2})T12:00:00\+09:00$/.exec(value);
	if (manual) return isYmdSeoulCalendarDate(manual[1]);
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
	const parsed = new Date(value);
	return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

type PreviewStub = {
	externalId: string;
	amountKrw: number;
	depositedAt: string;
	memo: string | null;
};
type PreviewDeposit = {
	id: string;
	amountKrw: number;
	depositedAt: string;
	memo: string | null;
	externalRef: string | null;
};
type PreviewLine = InvoiceLineForMatching;

// A stale form must not stage a feed row into a newly selected academy.
export function simulationStubImportScope(userId: string, academyId: string): string {
	return createHash('sha256')
		.update(JSON.stringify(['stub-import-v1', academyId, userId]))
		.digest('hex');
}

/** The transaction argument is the server-generated synthetic feed row, never a client record. */
export function simulationStageStubDeposit(
	userId: string,
	selected: string | null | undefined,
	scope: string,
	stub: PreviewStub
): 'ok' | 'forbidden' | 'invalid' | 'conflict' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const stage = () => {
			const actor =
				typeof selected === 'string' && selected
					? selectedSimulationMembership(userId, selected)
					: null;
			if (
				!actor ||
				!['academy_admin', 'office'].includes(actor.role) ||
				scope !== simulationStubImportScope(userId, actor.academyId)
			)
				return 'forbidden' as const;
			const flag = db
				.prepare('SELECT billing_auto_import AS enabled FROM academy_flags WHERE academy_id=?')
				.get(actor.academyId) as { enabled: number } | undefined;
			if (flag && flag.enabled !== 1) return 'forbidden' as const;
			if (
				process.env.OPEN_BANKING_ENABLED !== 'true' ||
				!validPreviewId(stub.externalId, 128) ||
				!validPreviewAmount(stub.amountKrw) ||
				!validPreviewDate(stub.depositedAt) ||
				!stub.depositedAt.endsWith('Z') ||
				(stub.memo !== null && (typeof stub.memo !== 'string' || stub.memo.length > 200))
			)
				return 'invalid' as const;
			const memo = stub.memo?.trim() || 'open-banking stub';
			// No uniqueness migration: legacy duplicates remain intact. BEGIN IMMEDIATE serializes
			// reference lookup and insertion across SQLite writers, including matched history.
			const prior = db
				.prepare(
					'SELECT amount_krw AS amountKrw,deposited_at AS depositedAt,memo,status FROM deposits WHERE academy_id=? AND external_ref=?'
				)
				.all(actor.academyId, stub.externalId) as {
				amountKrw: number;
				depositedAt: string;
				memo: string | null;
				status: string;
			}[];
			if (prior.length) {
				const old = prior[0];
				return prior.length === 1 &&
					['unmatched', 'matched'].includes(old.status) &&
					old.amountKrw === stub.amountKrw &&
					old.depositedAt === stub.depositedAt &&
					old.memo === memo
					? ('ok' as const)
					: ('conflict' as const);
			}
			db.prepare(
				'INSERT INTO deposits (id,academy_id,amount_krw,deposited_at,memo,external_ref,status) VALUES (?,?,?,?,?,?,?)'
			).run(
				'deposit-' + randomUUID(),
				actor.academyId,
				stub.amountKrw,
				stub.depositedAt,
				memo,
				stub.externalId,
				'unmatched'
			);
			return 'ok' as const;
		};
		const result = stage();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationDepositPreview(
	userId: string,
	selected: string | null | undefined,
	stubs: PreviewStub[]
) {
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		return readSimulationDepositPreview(db, userId, selected, stubs);
	} finally {
		db.exec('COMMIT');
	}
}

// Called only inside a read or write transaction; confirmation reuses the same eligibility logic.
function readSimulationDepositPreview(
	db: DatabaseSync,
	userId: string,
	selected: string | null | undefined,
	stubs: PreviewStub[]
) {
	const actor = selectedSimulationMembership(userId, selected);
	const empty = {
		enabled: false,
		rows: [] as LocalDepositPreviewRow[],
		matchingLines: [] as PreviewLine[],
		pendingDeposits: [] as PreviewDeposit[],
		suggestions: [] as DepositMatchSuggestion[],
		stubRows: [] as PreviewStub[]
	};
	if (!actor || !['academy_admin', 'office'].includes(actor.role)) return empty;
	const flag = db
		.prepare('SELECT billing_auto_import AS enabled FROM academy_flags WHERE academy_id=?')
		.get(actor.academyId) as { enabled: number } | undefined;
	if (flag && flag.enabled !== 1) return empty;
	const matchingLines = (
		db
			.prepare(
				`
   SELECT i.id, e.id AS enrollmentId, s.name AS studentName, c.name AS courseName,
          i.amount_krw AS amountKrw, i.description, COALESCE(i.due_date,'') AS dueDate, i.status, NULL AS paidAt
   FROM invoices i
   JOIN enrollments e ON e.id=i.enrollment_id AND e.academy_id=i.academy_id AND e.student_id=i.student_id
   JOIN students s ON s.id=i.student_id AND s.academy_id=i.academy_id
   JOIN courses c ON c.id=e.course_id AND c.academy_id=i.academy_id
   WHERE i.academy_id=? AND i.status='open'
    AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id=i.id)
   ORDER BY i.id
  `
			)
			.all(actor.academyId) as PreviewLine[]
	).filter(
		(l) =>
			validPreviewId(l.id) &&
			validPreviewId(l.enrollmentId) &&
			validPreviewAmount(l.amountKrw) &&
			typeof l.studentName === 'string' &&
			l.studentName.trim().length > 0 &&
			typeof l.courseName === 'string' &&
			l.courseName.trim().length > 0
	);
	const stored = db
		.prepare(
			`
   SELECT id,amount_krw AS amountKrw,deposited_at AS depositedAt,memo,external_ref AS externalRef
   FROM deposits WHERE academy_id=? AND status='unmatched' ORDER BY deposited_at DESC,id
  `
		)
		.all(actor.academyId) as PreviewDeposit[];
	const references = db
		.prepare(
			`
   SELECT external_ref AS ref,COUNT(*) AS count FROM deposits
   WHERE academy_id=? AND external_ref IS NOT NULL GROUP BY external_ref
  `
		)
		.all(actor.academyId) as { ref: string; count: number }[];
	const counts = new Map(references.map((r) => [r.ref, r.count]));
	const stubCounts = new Map<string, number>();
	for (const row of stubs)
		stubCounts.set(row.externalId, (stubCounts.get(row.externalId) ?? 0) + 1);
	const raw = [
		...stored.map((row) => ({ ...row, source: 'stored' as const })),
		...stubs.map((row) => ({
			id: row.externalId,
			amountKrw: row.amountKrw,
			depositedAt: row.depositedAt,
			memo: row.memo,
			externalRef: row.externalId,
			source: 'stub' as const
		}))
	];
	const rows: LocalDepositPreviewRow[] = [];
	const proposals = new Map<LocalDepositPreviewRow, DepositMatchSuggestion>();
	for (const row of raw) {
		const validId = validPreviewId(row.id);
		const validAmount = validPreviewAmount(row.amountKrw);
		const validDate = validPreviewDate(row.depositedAt);
		const validMemo = row.memo === null || (typeof row.memo === 'string' && row.memo.length <= 200);
		const validRef = row.externalRef === null || validPreviewId(row.externalRef, 128);
		const preview: LocalDepositPreviewRow = {
			source: row.source,
			id: validId ? row.id : '',
			amountKrw: validAmount ? row.amountKrw : null,
			depositedAt: validDate ? row.depositedAt : null,
			memo: validMemo ? row.memo : null,
			externalRef: validRef ? row.externalRef : null,
			status: 'invalid',
			candidateCount: 0,
			matchToken: null,
			suggestion: null
		};
		rows.push(preview);
		if (
			!validId ||
			!validAmount ||
			!validDate ||
			!validMemo ||
			!validRef ||
			(row.source === 'stub' && !validPreviewId(row.id, 128))
		)
			continue;
		const count = row.externalRef === null ? 0 : (counts.get(row.externalRef) ?? 0);
		if (
			(row.source === 'stub' && (count > 0 || (stubCounts.get(row.id) ?? 0) > 1)) ||
			(row.source === 'stored' && count > 1)
		) {
			preview.status = 'duplicate';
			continue;
		}
		const candidates = matchingLines.filter((line) => line.amountKrw === row.amountKrw);
		preview.candidateCount = candidates.length;
		const suggestion = suggestDepositMatches([row], candidates)[0];
		if (!suggestion) {
			preview.status = candidates.length ? 'ambiguous' : 'unmatched';
			continue;
		}
		proposals.set(preview, suggestion);
	}
	// A single invoice must never be suggested for competing deposits.
	const targetCounts = new Map<string, number>();
	for (const proposal of proposals.values())
		targetCounts.set(proposal.invoiceLineId, (targetCounts.get(proposal.invoiceLineId) ?? 0) + 1);
	const suggestions: DepositMatchSuggestion[] = [];
	for (const [preview, proposal] of proposals) {
		if (targetCounts.get(proposal.invoiceLineId) !== 1) {
			preview.status = 'ambiguous';
			continue;
		}
		const line = matchingLines.find((l) => l.id === proposal.invoiceLineId)!;
		preview.status = 'suggested';
		preview.suggestion = {
			invoiceLineId: line.id,
			confidence: proposal.confidence,
			studentName: line.studentName,
			courseName: line.courseName
		};
		if (preview.source === 'stored') {
			suggestions.push(proposal);
			if (
				preview.candidateCount === 1 &&
				selected === actor.academyId &&
				canonicalMatchId(preview.id) &&
				canonicalMatchId(line.id)
			) {
				const dep = stored.find((d) => d.id === preview.id)!;
				const invoice = confirmationInvoice(db, actor.academyId, line.id);
				if (invoice && !existingDepositMatch(db, dep.id, line.id))
					preview.matchToken = depositMatchToken(userId, actor.academyId, dep, invoice);
			}
		}
	}
	const validStored = stored.filter((row) =>
		rows.some((p) => p.source === 'stored' && p.id === row.id && p.status !== 'invalid')
	);
	const stubRows = stubs.filter((row) =>
		rows.some((p) => p.source === 'stub' && p.id === row.externalId && p.status !== 'invalid')
	);
	return {
		enabled: true,
		rows,
		matchingLines,
		pendingDeposits: validStored,
		suggestions,
		stubRows
	};
}

function canonicalMatchId(value: string): boolean {
	return /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

export function simulationDepositMatchScope(userId: string, academyId: string): string {
	return createHash('sha256')
		.update(JSON.stringify(['deposit-match-v1', academyId, userId]))
		.digest('hex');
}

type ConfirmationInvoice = {
	id: string;
	enrollmentId: string;
	studentId: string;
	courseId: string;
	studentName: string;
	courseName: string;
	amountKrw: number;
	status: string;
};

function confirmationInvoice(db: DatabaseSync, academyId: string, id: string) {
	return db
		.prepare(
			`
		SELECT i.id,i.enrollment_id AS enrollmentId,i.student_id AS studentId,e.course_id AS courseId,
			s.name AS studentName,c.name AS courseName,i.amount_krw AS amountKrw,i.status
		FROM invoices i
		JOIN enrollments e ON e.id=i.enrollment_id AND e.academy_id=i.academy_id AND e.student_id=i.student_id
		JOIN students s ON s.id=i.student_id AND s.academy_id=i.academy_id
		JOIN courses c ON c.id=e.course_id AND c.academy_id=i.academy_id
		WHERE i.academy_id=? AND i.id=?
	`
		)
		.get(academyId, id) as ConfirmationInvoice | undefined;
}

function depositMatchToken(
	userId: string,
	academyId: string,
	deposit: PreviewDeposit,
	invoice: ConfirmationInvoice
): string {
	return createHash('sha256')
		.update(
			JSON.stringify([
				'deposit-match-state-v1',
				academyId,
				userId,
				deposit.id,
				deposit.amountKrw,
				deposit.depositedAt,
				deposit.memo,
				deposit.externalRef,
				invoice.id,
				invoice.enrollmentId,
				invoice.studentId,
				invoice.courseId,
				invoice.studentName,
				invoice.courseName,
				invoice.amountKrw
			])
		)
		.digest('hex');
}

function existingDepositMatch(db: DatabaseSync, depositId: string, invoiceId: string): boolean {
	return Boolean(
		db
			.prepare('SELECT 1 FROM deposit_matches WHERE deposit_id=? OR invoice_id=?')
			.get(depositId, invoiceId)
	);
}

/** Explicit, full-amount local confirmation only. Preview tokens are state checks, not authorization. */
export function simulationConfirmDeposit(
	userId: string,
	selected: string | null | undefined,
	scope: string,
	token: string,
	depositId: string,
	invoiceId: string,
	stubs: PreviewStub[]
): 'ok' | 'forbidden' | 'conflict' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const confirm = () => {
			const actor =
				typeof selected === 'string' && selected
					? selectedSimulationMembership(userId, selected)
					: null;
			if (
				!actor ||
				!['academy_admin', 'office'].includes(actor.role) ||
				scope !== simulationDepositMatchScope(userId, actor.academyId)
			)
				return 'forbidden' as const;
			const academyId = actor.academyId;
			const flag = db
				.prepare('SELECT billing_auto_import AS enabled FROM academy_flags WHERE academy_id=?')
				.get(academyId) as { enabled: number } | undefined;
			if (flag && flag.enabled !== 1) return 'forbidden' as const;
			if (
				!canonicalMatchId(depositId) ||
				!canonicalMatchId(invoiceId) ||
				!/^[a-f0-9]{64}$/.test(token)
			)
				return 'conflict' as const;
			const dep = db
				.prepare(
					`SELECT id,amount_krw AS amountKrw,deposited_at AS depositedAt,
				memo,external_ref AS externalRef,status FROM deposits WHERE academy_id=? AND id=?`
				)
				.get(academyId, depositId) as (PreviewDeposit & { status: string }) | undefined;
			const inv = confirmationInvoice(db, academyId, invoiceId);
			if (
				!dep ||
				!inv ||
				!validPreviewAmount(dep.amountKrw) ||
				!validPreviewDate(dep.depositedAt) ||
				(dep.memo !== null && (typeof dep.memo !== 'string' || dep.memo.length > 200)) ||
				(dep.externalRef !== null && !validPreviewId(dep.externalRef, 128)) ||
				!validPreviewAmount(inv.amountKrw) ||
				inv.amountKrw !== dep.amountKrw ||
				token !== depositMatchToken(userId, academyId, dep, inv)
			)
				return 'conflict' as const;
			if (dep.externalRef !== null) {
				const n = db
					.prepare('SELECT COUNT(*) AS n FROM deposits WHERE academy_id=? AND external_ref=?')
					.get(academyId, dep.externalRef) as { n: number };
				if (n.n !== 1) return 'conflict' as const;
			}
			const paidAt = new Date(dep.depositedAt).toISOString();
			const prior = db
				.prepare(
					`SELECT academy_id AS academyId,invoice_id AS invoiceId,payment_id AS paymentId,
				match_token AS token,matched_by_user_id AS actor FROM deposit_matches WHERE deposit_id=?`
				)
				.get(depositId) as
				| { academyId: string; invoiceId: string; paymentId: string; token: string; actor: string }
				| undefined;
			const receipts = db
				.prepare(
					`SELECT id,academy_id AS academyId,amount_krw AS amountKrw,paid_at AS paidAt,
				method,recorded_by_user_id AS actor FROM payments WHERE invoice_id=?`
				)
				.all(invoiceId) as {
				id: string;
				academyId: string;
				amountKrw: number;
				paidAt: string;
				method: string;
				actor: string;
			}[];
			if (prior) {
				const payment = receipts[0];
				return prior.academyId === academyId &&
					prior.invoiceId === invoiceId &&
					prior.token === token &&
					prior.actor === userId &&
					dep.status === 'matched' &&
					inv.status === 'paid' &&
					receipts.length === 1 &&
					payment.id === prior.paymentId &&
					payment.academyId === academyId &&
					payment.amountKrw === dep.amountKrw &&
					payment.paidAt === paidAt &&
					payment.method === 'bank_import' &&
					payment.actor === userId
					? ('ok' as const)
					: ('conflict' as const);
			}
			if (
				dep.status !== 'unmatched' ||
				inv.status !== 'open' ||
				receipts.length ||
				existingDepositMatch(db, depositId, invoiceId)
			)
				return 'conflict' as const;
			const preview = readSimulationDepositPreview(db, userId, selected, stubs);
			const candidate = preview.rows.find((r) => r.source === 'stored' && r.id === depositId);
			if (
				!candidate ||
				candidate.status !== 'suggested' ||
				candidate.candidateCount !== 1 ||
				candidate.suggestion?.invoiceLineId !== invoiceId ||
				candidate.matchToken !== token
			)
				return 'conflict' as const;
			const paymentId = 'payment-' + randomUUID();
			db.prepare(
				'INSERT INTO payments (id,academy_id,invoice_id,amount_krw,paid_at,method,recorded_by_user_id) VALUES (?,?,?,?,?,?,?)'
			).run(paymentId, academyId, invoiceId, dep.amountKrw, paidAt, 'bank_import', userId);
			if (
				db
					.prepare(
						"UPDATE invoices SET status='paid' WHERE academy_id=? AND id=? AND status='open' AND amount_krw=?"
					)
					.run(academyId, invoiceId, dep.amountKrw).changes !== 1
			)
				throw new Error('invoice confirmation failed');
			if (
				db
					.prepare(
						"UPDATE deposits SET status='matched' WHERE academy_id=? AND id=? AND status='unmatched'"
					)
					.run(academyId, depositId).changes !== 1
			)
				throw new Error('deposit confirmation failed');
			db.prepare(
				'INSERT INTO deposit_matches(deposit_id,academy_id,invoice_id,payment_id,match_token,matched_by_user_id,matched_at) VALUES (?,?,?,?,?,?,?)'
			).run(depositId, academyId, invoiceId, paymentId, token, userId, new Date().toISOString());
			return 'ok' as const;
		};
		const result = confirm();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export type SimulationCourseRevenueRow = {
	courseId: string;
	courseName: string;
	teacherName: string;
	paidCount: number;
	paidTotalKrw: number;
	openCount: number;
	openTotalKrw: number;
};

export function simulationCourseRevenueData(
	month: string,
	scope: SimulationAttendanceScope
): { rows: SimulationCourseRevenueRow[]; scopeWarning: string | null } | null {
	if (!scope.userId || !scope.academyId) return null;
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const member = attendanceMember(scope);
		if (!member) return null;
		if (
			member.role === 'teacher' &&
			(!member.linkedTeacherId ||
				!db
					.prepare('SELECT id FROM teachers WHERE id=? AND academy_id=?')
					.get(member.linkedTeacherId, member.academyId))
		) {
			return {
				rows: [],
				scopeWarning:
					'강사 계정에 유효한 담당 클래스 연결(linkedTeacherId)이 없습니다. 관리자에게 문의하세요.'
			};
		}
		const rows = db
			.prepare(
				`SELECT c.id AS courseId, c.name AS courseName, COALESCE(t.name, '—') AS teacherName,
					COALESCE(SUM(COALESCE(p.monthCount,0)), 0) AS paidCount,
					COALESCE(SUM(COALESCE(p.monthTotal,0)), 0) AS paidTotalKrw,
					COALESCE(SUM(CASE WHEN i.status = 'open' THEN 1 ELSE 0 END), 0) AS openCount,
					COALESCE(SUM(CASE WHEN i.status = 'open' THEN MAX(0,i.amount_krw - COALESCE(p.received,0)) ELSE 0 END), 0) AS openTotalKrw
			 FROM enrollments e ${makeupEnrollmentJoins}
			 JOIN invoices i ON i.enrollment_id = e.id AND i.academy_id = e.academy_id AND i.student_id = e.student_id
			 LEFT JOIN (SELECT invoice_id, academy_id, SUM(amount_krw) AS received, SUM(CASE WHEN strftime('%Y-%m',paid_at,'+9 hours') = ? THEN 1 ELSE 0 END) AS monthCount, SUM(CASE WHEN strftime('%Y-%m',paid_at,'+9 hours') = ? THEN amount_krw ELSE 0 END) AS monthTotal FROM payments GROUP BY academy_id,invoice_id) p ON p.invoice_id = i.id AND p.academy_id = c.academy_id
			 WHERE ${makeupEnrollmentPredicate}
			 GROUP BY c.id, c.name, t.name
			 HAVING paidCount > 0 OR openCount > 0
			 ORDER BY c.name`
			)
			.all(month, month, ...makeupScopeParams(member)) as SimulationCourseRevenueRow[];
		return { rows, scopeWarning: null };
	} finally {
		db.exec('ROLLBACK');
	}
}

export function simulationCreateInvoice(
	userId: string,
	selected: string | null | undefined,
	expectedRole: string,
	enrollmentId: string,
	amountKrw: number,
	dueDate: string,
	description: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' {
	if (!userId || !selected) return 'forbidden';
	if (
		!validPreviewId(enrollmentId) ||
		!Number.isSafeInteger(amountKrw) ||
		amountKrw < 1 ||
		amountKrw > 1_000_000_000 ||
		!isYmdSeoulCalendarDate(dueDate) ||
		!description ||
		description.length > 500 ||
		description !== description.trim()
	)
		return 'invalid';
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = simulationFinanceActor(userId, selected);
		if (!actor || actor.role !== expectedRole) return 'forbidden';
		const enrollment = db
			.prepare(
				`SELECT e.id,e.student_id AS studentId FROM enrollments e
			JOIN students s ON s.id=e.student_id AND s.academy_id=e.academy_id
			JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id
			WHERE e.academy_id=? AND e.id=?`
			)
			.get(actor.academyId, enrollmentId) as { id: string; studentId: string } | undefined;
		if (!enrollment) return 'missing';
		const result = db
			.prepare(
				"INSERT INTO invoices (id,academy_id,enrollment_id,student_id,amount_krw,status,due_date,description) VALUES (?,?,?,?,?,'open',?,?)"
			)
			.run(
				`invoice-${randomUUID()}`,
				actor.academyId,
				enrollment.id,
				enrollment.studentId,
				amountKrw,
				dueDate,
				description
			);
		if (result.changes !== 1) throw new Error('Invoice insert did not create one row');
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

type ManualReceiptResult = 'ok' | 'missing' | 'paid' | 'forbidden' | 'invalid' | 'conflict';

// Same deterministic active membership as simulationUser; never trust a submitted tenant or role.
export function simulationFinanceActor(userId: string, selected?: string | null) {
	const actor = selectedSimulationMembership(userId, selected);
	return actor && ['academy_admin', 'office', 'super_admin'].includes(actor.role)
		? { academyId: actor.academyId, role: actor.role }
		: null;
}

export function simulationDeleteUnpaidInvoice(
	userId: string,
	selected: string | null | undefined,
	expectedRole: string,
	id: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	if (!userId || !selected) return 'forbidden';
	if (!validPreviewId(id)) return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = simulationFinanceActor(userId, selected);
		if (!actor || actor.role !== expectedRole) return 'forbidden';
		const result = db
			.prepare(`DELETE FROM invoices AS i WHERE i.id=? AND i.academy_id=? AND ${deletableInvoice}`)
			.run(id, actor.academyId);
		if (result.changes !== 1) {
			const exists = db
				.prepare('SELECT 1 FROM invoices WHERE id=? AND academy_id=?')
				.get(id, actor.academyId);
			return exists ? 'conflict' : 'missing';
		}
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationReceiptScope(userId: string, academyId: string): string {
	return createHash('sha256')
		.update(JSON.stringify(['manual-receipt-v1', academyId, userId]))
		.digest('hex');
}

function scopedReceiptKey(requestId: string) {
	return /^[a-f0-9]{64}_[a-f0-9-]{36}$/.test(requestId);
}

function manualReceiptId(academyId: string, userId: string, requestId: string): string {
	return (
		'payment-request-' +
		createHash('sha256')
			.update(JSON.stringify([academyId, userId, requestId]))
			.digest('hex')
	);
}

/** Read-only reconciliation; absence is not proof that an in-flight request cannot commit. */
export function simulationReceiptStatus(
	userId: string,
	scope: string,
	id: string,
	amount: number,
	requestId: string,
	selected?: string | null
) {
	const actor = simulationFinanceActor(userId, selected);
	if (
		!actor ||
		!['academy_admin', 'office'].includes(actor.role) ||
		scope !== simulationReceiptScope(userId, actor.academyId)
	)
		return 'forbidden' as const;
	if (
		!id ||
		id.length > 256 ||
		!Number.isSafeInteger(amount) ||
		amount < 1 ||
		amount > 1_000_000_000 ||
		!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)
	)
		return 'invalid' as const;
	if (!scopedReceiptKey(requestId)) return 'invalid' as const;
	if (!requestId.startsWith(scope + '_')) return 'forbidden' as const;
	const db = getDatabase();
	const invoice = db
		.prepare(
			`SELECT i.status, i.amount_krw AS amountKrw,
		COALESCE((SELECT SUM(p.amount_krw) FROM payments p WHERE p.academy_id=i.academy_id AND p.invoice_id=i.id),0) AS received
		FROM invoices i WHERE i.academy_id=? AND i.id=?`
		)
		.get(actor.academyId, id) as
		| { status: string; amountKrw: number; received: number }
		| undefined;
	if (!invoice) return 'forbidden' as const;
	const prior = db
		.prepare(
			'SELECT invoice_id AS invoiceId, amount_krw AS amountKrw FROM payments WHERE id=? AND academy_id=? AND recorded_by_user_id=? AND method=?'
		)
		.get(manualReceiptId(actor.academyId, userId, requestId), actor.academyId, userId, 'manual') as
		| { invoiceId: string; amountKrw: number }
		| undefined;
	if (prior)
		return prior.invoiceId === id && prior.amountKrw === amount
			? ('completed' as const)
			: ('conflict' as const);
	if (
		invoice.status !== 'open' ||
		!Number.isSafeInteger(invoice.amountKrw) ||
		!Number.isSafeInteger(invoice.received) ||
		invoice.received < 0 ||
		invoice.amountKrw - invoice.received < amount
	)
		return 'rejected' as const;
	return 'not-found' as const;
}

/** Omitted amount settles remaining balance. Explicit receipts require a stable request key. */
export function simulationMarkInvoicePaid(
	id: string,
	userId: string,
	amount?: number,
	requestId?: string,
	recoveryScope?: string,
	selected?: string | null
): ManualReceiptResult {
	if (!userId || typeof userId !== 'string') return 'forbidden';
	const explicit = amount !== undefined;
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const record = (): ManualReceiptResult => {
			const actor = simulationFinanceActor(userId, selected);
			if (!actor || (explicit && actor.role === 'super_admin')) return 'forbidden';
			if (typeof id !== 'string' || !id) return 'missing';
			if (
				explicit &&
				(!Number.isSafeInteger(amount) ||
					amount! < 1 ||
					amount! > 1_000_000_000 ||
					typeof requestId !== 'string' ||
					!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
			)
				return 'invalid';
			if (!explicit && requestId !== undefined) return 'invalid';
			const academyId = actor.academyId;
			const currentScope = simulationReceiptScope(userId, academyId);
			if (
				recoveryScope !== undefined &&
				(!explicit || recoveryScope !== currentScope || !requestId || !scopedReceiptKey(requestId))
			)
				return 'forbidden';
			// Scoped UI keys cannot be transferred to another actor by removing or changing scope.
			if (requestId && scopedReceiptKey(requestId) && !requestId.startsWith(currentScope + '_'))
				return 'forbidden';
			const invoice = db
				.prepare(
					'SELECT amount_krw AS amountKrw, status FROM invoices WHERE academy_id = ? AND id = ?'
				)
				.get(academyId, id) as { amountKrw: number; status: string } | undefined;
			if (!invoice) return 'missing';
			// Existing payment primary key is the durable unique request identity.
			// Bind to actor and academy; compare invoice and amount before replay.
			const paymentId = explicit
				? manualReceiptId(academyId, userId, requestId!)
				: 'payment-' + randomUUID();
			if (explicit) {
				const previous = db
					.prepare(
						'SELECT invoice_id AS invoiceId, amount_krw AS amountKrw FROM payments WHERE id = ? AND academy_id = ? AND recorded_by_user_id = ? AND method = ?'
					)
					.get(paymentId, academyId, userId, 'manual') as
					| { invoiceId: string; amountKrw: number }
					| undefined;
				if (previous)
					return previous.invoiceId === id && previous.amountKrw === amount ? 'ok' : 'conflict';
			}
			if (invoice.status === 'paid') return 'paid';
			if (invoice.status !== 'open') return 'invalid';
			const totals = db
				.prepare(
					`SELECT COALESCE(SUM(amount_krw),0) AS received,
				COALESCE(SUM(CASE WHEN amount_krw <= 0 OR typeof(amount_krw) != 'integer' THEN 1 ELSE 0 END),0) AS invalid
				FROM payments WHERE academy_id = ? AND invoice_id = ?`
				)
				.get(academyId, id) as { received: number; invalid: number };
			const remaining = invoice.amountKrw - totals.received;
			if (
				totals.invalid ||
				!Number.isSafeInteger(invoice.amountKrw) ||
				!Number.isSafeInteger(totals.received) ||
				totals.received < 0 ||
				remaining <= 0
			)
				return 'invalid';
			const receiptAmount = amount ?? remaining;
			if (receiptAmount > remaining) return 'invalid';
			db.prepare(
				'INSERT INTO payments (id, academy_id, invoice_id, amount_krw, paid_at, method, recorded_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
			).run(paymentId, academyId, id, receiptAmount, new Date().toISOString(), 'manual', userId);
			if (receiptAmount === remaining) {
				const result = db
					.prepare(
						"UPDATE invoices SET status = 'paid' WHERE academy_id = ? AND id = ? AND status = 'open'"
					)
					.run(academyId, id);
				if (result.changes !== 1) throw new Error('Invoice settlement failed');
			}
			return 'ok';
		};
		const result = record();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationManualDepositScope(userId: string, academyId: string): string {
	return createHash('sha256')
		.update(JSON.stringify(['manual-deposit-v1', academyId, userId]))
		.digest('hex');
}

function validManualDepositText(value: string, max: number): boolean {
	return (
		typeof value === 'string' &&
		value.length <= max &&
		value === value.trim() &&
		Array.from(value).every((ch) => {
			const code = ch.charCodeAt(0);
			return code >= 32 && (code < 127 || code > 159);
		})
	);
}

/** Local manual staging only. A form key identifies one intent, not authorization. */
export function simulationCreateDeposit(
	userId: string,
	selected: string | null | undefined,
	key: string,
	amountKrw: number,
	depositedAt: string,
	memo: string,
	externalRef: string
): 'ok' | 'forbidden' | 'invalid' | 'conflict' {
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const stage = () => {
			const actor =
				typeof selected === 'string' && selected
					? selectedSimulationMembership(userId, selected)
					: null;
			if (
				!actor ||
				!['academy_admin', 'office'].includes(actor.role) ||
				!key.startsWith(simulationManualDepositScope(userId, actor.academyId) + '_')
			)
				return 'forbidden' as const;
			if (
				!/^[a-f0-9]{64}_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
					key
				) ||
				!validPreviewAmount(amountKrw) ||
				!validPreviewDate(depositedAt) ||
				!depositedAt.endsWith('T12:00:00+09:00') ||
				!validManualDepositText(memo, 200) ||
				!validManualDepositText(externalRef, 128)
			)
				return 'invalid' as const;
			const id =
				'deposit-manual-' +
				createHash('sha256')
					.update(JSON.stringify([actor.academyId, userId, key]))
					.digest('hex');
			const prior = db
				.prepare(
					'SELECT academy_id,amount_krw,deposited_at,memo,external_ref,status FROM deposits WHERE id=?'
				)
				.get(id) as
				| {
						academy_id: string;
						amount_krw: number;
						deposited_at: string;
						memo: string | null;
						external_ref: string | null;
						status: string;
				  }
				| undefined;
			if (prior)
				return prior.academy_id === actor.academyId &&
					prior.amount_krw === amountKrw &&
					prior.deposited_at === depositedAt &&
					prior.memo === (memo || null) &&
					prior.external_ref === (externalRef || null) &&
					['unmatched', 'matched'].includes(prior.status)
					? ('ok' as const)
					: ('conflict' as const);
			// Keep legacy duplicates intact. Serialize reference check and insert, including matched history.
			if (
				externalRef &&
				db
					.prepare('SELECT 1 FROM deposits WHERE academy_id=? AND external_ref=?')
					.get(actor.academyId, externalRef)
			)
				return 'conflict' as const;
			db.prepare(
				'INSERT INTO deposits (id,academy_id,amount_krw,deposited_at,memo,external_ref,status) VALUES (?,?,?,?,?,?,?)'
			).run(
				id,
				actor.academyId,
				amountKrw,
				depositedAt,
				memo || null,
				externalRef || null,
				'unmatched'
			);
			return 'ok' as const;
		};
		const result = stage();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

export function simulationAcademyMembersData(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	academyIdHex: string
) {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return null;
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') return null;
		const academy = db
			.prepare('SELECT name, status FROM academies WHERE id = ?')
			.get(academyIdHex) as { name: string; status: string } | undefined;
		if (!academy) return undefined;
		return {
			academyIdHex,
			academyName: academy.name,
			academyStatus: academy.status,
			notice: null as string | null,
			noticeMessage: null as string | null,
			inviteRows: [],
			inviteRoles: ['academy_admin', 'office', 'teacher', 'parent'] as const,
			inviteAcceptOrigin: 'http://localhost:5173',
			teacherOptions: db
				.prepare('SELECT id, name, subject FROM teachers WHERE academy_id = ? ORDER BY name')
				.all(academyIdHex) as Array<{ id: string; name: string; subject: string | null }>,
			rows: db
				.prepare(
					`SELECT m.user_id AS userId, m.role, m.linked_teacher_id AS linkedTeacherId,
				t.name AS linkedTeacherName FROM memberships m LEFT JOIN teachers t
				ON t.id = m.linked_teacher_id AND t.academy_id = m.academy_id
				WHERE m.academy_id = ? ORDER BY m.user_id`
				)
				.all(academyIdHex) as Array<{
				userId: string;
				role: string;
				linkedTeacherId: string | null;
				linkedTeacherName: string | null;
			}>
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

const portalPaymentScope = `WITH linked AS (
			SELECT s.id,s.name,s.grade,s.academy_id FROM parent_student_links l
			JOIN students s ON s.id=l.student_id AND s.academy_id=l.academy_id
			JOIN memberships m ON m.user_id=l.parent_user_id AND m.academy_id=l.academy_id AND m.role='parent'
			JOIN users u ON u.id=m.user_id
			WHERE l.academy_id=? AND l.parent_user_id=?
		), scoped_enrollments AS (
			SELECT e.id,e.academy_id,e.student_id,s.name AS studentName,c.name AS courseName
			FROM enrollments e JOIN linked s ON s.id=e.student_id AND s.academy_id=e.academy_id
			JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id
		), scoped_invoices AS (
			SELECT i.id,i.academy_id,i.amount_krw,i.status,i.due_date,i.description,e.studentName,e.courseName
			FROM invoices i JOIN scoped_enrollments e ON e.id=i.enrollment_id
			AND e.academy_id=i.academy_id AND e.student_id=i.student_id
			WHERE i.status IN ('open','paid')
		), scoped_payments AS (
			SELECT p.id,p.invoice_id,p.academy_id,p.amount_krw,p.paid_at,p.method,i.studentName,i.courseName,i.description
			FROM payments p JOIN scoped_invoices i ON i.id=p.invoice_id AND i.academy_id=p.academy_id
			WHERE p.amount_krw>0 AND p.method IN ('manual','bank_import')
		) `;
// Only recorded payment fields, never a reconstructed aggregate or issuer/tax document.
const validReceiptPaymentSql =
	"typeof(amount_krw)='integer' AND amount_krw BETWEEN 1 AND 9007199254740991 AND julianday(paid_at) IS NOT NULL";
function validReceiptDate(value: string): boolean {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))
		return false;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
function receiptPaidAtLabel(paidAt: string): string {
	return new Intl.DateTimeFormat('ko-KR', {
		timeZone: 'Asia/Seoul',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false
	}).format(new Date(paidAt));
}
type ScopedReceiptRow = {
	id: string;
	studentName: string;
	courseName: string;
	description: string;
	amountKrw: number;
	paidAt: string;
	method: 'manual' | 'bank_import';
};
export function simulationPortalReceipt(userId: string, academyId: string, paymentId: string) {
	if (!userId || !academyId) return { status: 'denied' as const };
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const member = selectedSimulationMembership(userId, academyId);
		if (member?.role !== 'parent' || member.linkedTeacherId !== null)
			return { status: 'denied' as const };
		const flag = db
			.prepare('SELECT parent_portal_enabled AS enabled FROM academy_flags WHERE academy_id=?')
			.get(academyId) as { enabled: number } | undefined;
		if (flag && flag.enabled !== 1) return { status: 'denied' as const };
		if (!paymentId) return { status: 'missing' as const };
		const row = db
			.prepare(
				portalPaymentScope +
					`SELECT id,studentName,courseName,description,amount_krw AS amountKrw,paid_at AS paidAt,method
   FROM scoped_payments WHERE id=? AND ${validReceiptPaymentSql}`
			)
			.get(academyId, userId, paymentId) as ScopedReceiptRow | undefined;
		if (!row || !validReceiptDate(row.paidAt)) return { status: 'missing' as const };
		const { paidAt, ...receipt } = row;
		return {
			status: 'ok' as const,
			academyDisplayName: member.academyName,
			receipt: { ...receipt, paidAtLabel: receiptPaidAtLabel(paidAt) }
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

export function simulationPortalData(userId: string, academyId: string) {
	if (!userId || !academyId) return null;
	const db = getDatabase();
	// A single read snapshot prevents a membership/link change between the related reads.
	db.exec('BEGIN');
	try {
		const member = selectedSimulationMembership(userId, academyId);
		if (member?.role !== 'parent') return null;
		const flags = db
			.prepare('SELECT parent_portal_enabled AS enabled FROM academy_flags WHERE academy_id=?')
			.get(academyId) as { enabled: number } | undefined;
		const parentPortalEnabled = flags === undefined || flags.enabled === 1;
		const academyOperationalStatus =
			member.status === 'inactive'
				? ('inactive' as const)
				: member.status === 'trial' &&
					  member.trialEndsAt !== null &&
					  (!Number.isFinite(Date.parse(member.trialEndsAt)) ||
							Date.parse(member.trialEndsAt) < Date.now())
					? ('trial_locked' as const)
					: ('active' as const);
		const scope = portalPaymentScope;
		const rows = parentPortalEnabled
			? (db
					.prepare(scope + 'SELECT id,name,grade FROM linked ORDER BY name,id')
					.all(academyId, userId) as Array<{ id: string; name: string; grade: string | null }>)
			: [];
		const enrollments = parentPortalEnabled
			? (db
					.prepare(
						scope +
							'SELECT id,student_id AS studentId,courseName FROM scoped_enrollments ORDER BY id'
					)
					.all(academyId, userId) as Array<{ id: string; studentId: string; courseName: string }>)
			: [];
		const students = rows.map((s) => ({
			...s,
			enrollments: enrollments
				.filter((e) => e.studentId === s.id)
				.map(({ id, courseName }) => ({ id, courseName }))
		}));
		const openInvoiceLines = parentPortalEnabled
			? (db
					.prepare(
						scope +
							`SELECT i.id,i.studentName,i.courseName,i.description,
			MAX(0,i.amount_krw-COALESCE((SELECT SUM(p.amount_krw) FROM scoped_payments p WHERE p.invoice_id=i.id AND p.academy_id=i.academy_id),0)) AS amountKrw,
			i.due_date AS dueDate FROM scoped_invoices i WHERE i.status='open' ORDER BY i.id`
					)
					.all(academyId, userId) as Array<{
					id: string;
					studentName: string;
					courseName: string;
					description: string;
					amountKrw: number;
					dueDate: string | null;
				}>)
			: [];
		let earliestOpenDueDate: string | null = null;
		for (const line of openInvoiceLines) {
			const d = line.dueDate;
			if (
				d &&
				isYmdSeoulCalendarDate(d) &&
				(earliestOpenDueDate === null || d < earliestOpenDueDate)
			)
				earliestOpenDueDate = d;
		}
		const paymentHistoryCap = 40;
		const recentAttendanceCap = 48;
		const paymentRows = parentPortalEnabled
			? (db
					.prepare(
						scope +
							`SELECT id,studentName,courseName,description,
			amount_krw AS amountKrw,paid_at AS paidAt,method,NULL AS note,NULL AS externalRef
			FROM scoped_payments WHERE ${validReceiptPaymentSql} ORDER BY paid_at DESC,id LIMIT ?`
					)
					.all(academyId, userId, paymentHistoryCap) as Array<{
					id: string;
					studentName: string;
					courseName: string;
					description: string;
					amountKrw: number;
					paidAt: string;
					method: 'manual' | 'bank_import';
					note: null;
					externalRef: null;
				}>)
			: [];
		const paymentHistory = paymentRows
			.filter((row) => validReceiptDate(row.paidAt))
			.map(({ paidAt, ...row }) => ({ ...row, paidAtLabel: receiptPaidAtLabel(paidAt) }));
		const recentAttendance = parentPortalEnabled
			? (db
					.prepare(
						scope +
							`SELECT a.enrollment_id || ':' || a.session_date AS id,a.session_date AS sessionDate,a.status,e.studentName,e.courseName
			FROM attendance a JOIN scoped_enrollments e ON e.id=a.enrollment_id
			WHERE a.status IN ('present','late','absent') ORDER BY a.session_date DESC,e.id LIMIT ?`
					)
					.all(academyId, userId, recentAttendanceCap) as Array<{
					id: string;
					sessionDate: string;
					status: AttendanceStatus;
					studentName: string;
					courseName: string;
				}>)
			: [];
		const communicationsEnabled = communicationsFlag(db, academyId);
		const announcements =
			parentPortalEnabled && communicationsEnabled && member.linkedTeacherId === null
				? (db
						.prepare(
							scope +
								`SELECT a.id,a.title,a.body,a.created_at AS createdAt
			FROM announcements a JOIN announcement_audiences t ON t.announcement_id=a.id AND t.academy_id=a.academy_id
			WHERE a.academy_id=? AND (
				(t.target_type='all' AND t.target_id IS NULL) OR
				(t.target_type='student' AND EXISTS(SELECT 1 FROM linked l WHERE l.id=t.target_id AND l.academy_id=a.academy_id)) OR
				(t.target_type='course' AND EXISTS(SELECT 1 FROM linked l JOIN enrollments e ON e.student_id=l.id AND e.academy_id=l.academy_id
					JOIN courses c ON c.id=e.course_id AND c.academy_id=e.academy_id WHERE c.id=t.target_id AND c.academy_id=a.academy_id))
			) ORDER BY a.created_at DESC,a.id LIMIT 10`
						)
						.all(academyId, userId, academyId) as {
						id: string;
						title: string;
						body: string;
						createdAt: string;
					}[])
				: [];
		return {
			academyDisplayName: member.academyName,
			academyOperationalStatus,
			parentPortalEnabled,
			communicationsEnabled,
			announcements,
			students,
			openInvoiceLines,
			earliestOpenDueDate,
			paymentHistory,
			recentAttendance,
			recentAttendanceCap,
			paymentHistoryCap,
			settingsSupported: parentPortalEnabled && member.linkedTeacherId === null,
			receiptPrintSupported: parentPortalEnabled && member.linkedTeacherId === null,
			receiptPrintViaRoute: true
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

/** Account-wide local consent only. No contact edits or delivery integration. */
function readParentSettings(userId: string, academyId: string) {
	if (!userId || !academyId) return null;
	const member = selectedSimulationMembership(userId, academyId);
	if (member?.role !== 'parent' || member.linkedTeacherId !== null) return null;
	const db = getDatabase();
	const flag = db
		.prepare('SELECT parent_portal_enabled AS enabled FROM academy_flags WHERE academy_id=?')
		.get(academyId) as { enabled: number } | undefined;
	if (flag && flag.enabled !== 1) return null;
	const pref = db
		.prepare(
			'SELECT email_notify_consent_at AS consentAt, revision FROM user_notification_preferences WHERE user_id=?'
		)
		.get(userId) as { consentAt: string | null; revision: string } | undefined;
	if (
		pref &&
		(typeof pref.revision !== 'string' ||
			!pref.revision ||
			(pref.consentAt !== null && !Number.isFinite(Date.parse(pref.consentAt))))
	)
		return null;
	return {
		accountEmail: member.email,
		emailConsent: pref?.consentAt != null,
		consentAt: pref?.consentAt ?? null,
		// This is a stale-form guard, not authentication. Authority is always derived from the current session and persisted membership.
		preferenceVersion: createHash('sha256')
			.update(JSON.stringify([userId, academyId, pref?.revision ?? null]))
			.digest('hex')
	};
}
export function simulationParentSettings(userId: string, academyId: string) {
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const data = readParentSettings(userId, academyId);
		return data
			? {
					accountEmail: data.accountEmail,
					emailConsent: data.emailConsent,
					preferenceVersion: data.preferenceVersion
				}
			: null;
	} finally {
		db.exec('ROLLBACK');
	}
}
export function simulationSaveParentSettings(
	userId: string,
	academyId: string,
	version: string,
	next: boolean
): 'ok' | 'denied' | 'stale' {
	if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version) || typeof next !== 'boolean')
		return 'denied';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const data = readParentSettings(userId, academyId);
		if (!data) return 'denied';
		if (data.preferenceVersion !== version) return 'stale';
		const at = next ? (data.consentAt ?? new Date().toISOString()) : null;
		db.prepare(
			`INSERT INTO user_notification_preferences(user_id,email_notify_consent_at,revision) VALUES (?,?,?)
  ON CONFLICT(user_id) DO UPDATE SET email_notify_consent_at=excluded.email_notify_consent_at,revision=excluded.revision`
		).run(userId, at, randomUUID());
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

/** Local SQLite settings expose only the consumed parent portal flag. */
function readAcademyPortalSettings(userId: string, academyId: string) {
	if (!userId || !academyId) return null;
	const member = selectedSimulationMembership(userId, academyId);
	if (member?.role !== 'academy_admin' || member.linkedTeacherId !== null) return null;
	const flag = getDatabase()
		.prepare(
			'SELECT parent_portal_enabled AS enabled, communications_enabled AS communications, billing_auto_import AS billing FROM academy_flags WHERE academy_id=?'
		)
		.get(academyId) as { enabled: number; communications: number; billing: number } | undefined;
	if (flag && flag.enabled !== 0 && flag.enabled !== 1) return null;
	return {
		academyId,
		academyName: member.academyName,
		parentPortalEnabled: flag ? flag.enabled === 1 : true,
		communicationsEnabled: flag
			? (flag.communications === 0 || flag.communications === 1) &&
				(flag.billing === 0 || flag.billing === 1)
				? flag.communications === 1
				: null
			: true
	};
}

export function simulationAcademyPortalSettings(userId: string, academyId: string) {
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		return readAcademyPortalSettings(userId, academyId);
	} finally {
		db.exec('ROLLBACK');
	}
}

export function simulationSaveAcademyPortalSettings(
	userId: string,
	academyId: string,
	expected: boolean,
	next: boolean
): 'ok' | 'denied' | 'stale' {
	if (typeof expected !== 'boolean' || typeof next !== 'boolean') return 'denied';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const data = readAcademyPortalSettings(userId, academyId);
		if (!data) return 'denied';
		if (data.parentPortalEnabled !== expected) return 'stale';
		// Preserve all other flags. New rows use the existing platform default (COALESCE(...,1)).
		db.prepare(
			`INSERT INTO academy_flags (academy_id,billing_auto_import,parent_portal_enabled,communications_enabled)
    VALUES (?,1,?,1) ON CONFLICT(academy_id) DO UPDATE SET parent_portal_enabled=excluded.parent_portal_enabled`
		).run(academyId, Number(next));
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationSaveAcademyCommunicationsSettings(
	userId: string,
	academyId: string,
	expected: boolean,
	next: boolean
): 'ok' | 'denied' | 'stale' {
	if (typeof expected !== 'boolean' || typeof next !== 'boolean') return 'denied';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const data = readAcademyPortalSettings(userId, academyId);
		if (!data || data.communicationsEnabled === null) return 'denied';
		if (data.communicationsEnabled !== expected) return 'stale';
		// Only this flag is edited. The other flags keep their current values or existing defaults.
		db.prepare(
			`INSERT INTO academy_flags (academy_id,billing_auto_import,parent_portal_enabled,communications_enabled)
   VALUES (?,1,1,?) ON CONFLICT(academy_id) DO UPDATE SET communications_enabled=excluded.communications_enabled`
		).run(academyId, Number(next));
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationAcademiesData(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole
) {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return null;
	ensureSimulationSeed();
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') return null;
		const academies = db
			.prepare(
				`SELECT a.id, a.name, a.status, a.trial_ends_at AS trialEndsAt,
				COALESCE(f.billing_auto_import, 1) AS billingAutoImport,
				COALESCE(f.parent_portal_enabled, 1) AS parentPortalEnabled,
				COALESCE(f.communications_enabled, 1) AS communicationsEnabled
				FROM academies a LEFT JOIN academy_flags f ON f.academy_id = a.id ORDER BY a.name`
			)
			.all() as Array<{
			id: string;
			name: string;
			status: string;
			trialEndsAt: string | null;
			billingAutoImport: number;
			parentPortalEnabled: number;
			communicationsEnabled: number;
		}>;
		return {
			defaultAcademyIdHex: 'academy-demo',
			rows: academies.map((academy) => ({
				id: academy.id,
				name: academy.name,
				status: academy.status,
				trialEndsAt: academy.trialEndsAt,
				billingAutoImport: Boolean(academy.billingAutoImport),
				parentPortalEnabled: Boolean(academy.parentPortalEnabled),
				communicationsEnabled: Boolean(academy.communicationsEnabled)
			})),
			dbError: null as string | null
		};
	} finally {
		db.exec('ROLLBACK');
	}
}

function insertSimulationAcademy(
	db: DatabaseSync,
	userId: string,
	name: string,
	status: 'active' | 'trial',
	trialEndsAt: string | null
): string {
	const id = 'academy-' + randomUUID();
	const academy = db
		.prepare('INSERT INTO academies (id,name,status,trial_ends_at) VALUES (?,?,?,?)')
		.run(id, name, status, trialEndsAt);
	if (academy.changes !== 1) throw new Error('Academy insert did not create one row');
	const membership = db
		.prepare('INSERT INTO memberships (user_id,academy_id,role,linked_teacher_id) VALUES (?,?,?,?)')
		.run(userId, id, 'super_admin', null);
	if (membership.changes !== 1) throw new Error('Membership insert did not create one row');
	return id;
}

export function simulationCreateAcademy(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	name: string
): 'ok' | 'forbidden' | 'invalid' {
	// Existing /platform/academies route is reachable only in the demo selection.
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') return 'forbidden';
		insertSimulationAcademy(db, userId, name.trim(), 'active', null);
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationUpdateAcademyStatus(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	id: string,
	status: 'active' | 'inactive'
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (typeof id !== 'string' || !id.trim() || !['active', 'inactive'].includes(status))
		return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') return 'forbidden';
		if (status === 'inactive' && id === 'academy-demo') return 'invalid';
		const academy = db.prepare('SELECT status FROM academies WHERE id=?').get(id);
		if (!academy) return 'missing';
		if (status === 'active' && academy.status !== 'inactive') return 'conflict';
		const updated = db.prepare('UPDATE academies SET status=? WHERE id=?').run(status, id);
		if (updated.changes !== 1) throw new Error('Academy status update did not affect one row');
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationUpdateAcademyFlags(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	id: string,
	billingAutoImport: boolean,
	parentPortalEnabled: boolean,
	communicationsEnabled: boolean
): 'ok' | 'forbidden' | 'invalid' | 'missing' {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (
		typeof id !== 'string' ||
		!id.trim() ||
		[billingAutoImport, parentPortalEnabled, communicationsEnabled].some(
			(v) => typeof v !== 'boolean'
		)
	)
		return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') return 'forbidden';
		if (!db.prepare('SELECT id FROM academies WHERE id = ?').get(id)) return 'missing';
		const updated = db
			.prepare(
				`INSERT INTO academy_flags (academy_id, billing_auto_import, parent_portal_enabled, communications_enabled)
			VALUES (?, ?, ?, ?) ON CONFLICT(academy_id) DO UPDATE SET
			billing_auto_import = excluded.billing_auto_import,
			parent_portal_enabled = excluded.parent_portal_enabled,
			communications_enabled = excluded.communications_enabled`
			)
			.run(
				id,
				Number(billingAutoImport),
				Number(parentPortalEnabled),
				Number(communicationsEnabled)
			);
		if (updated.changes !== 1) throw new Error('Academy flags update did not affect one row');
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationMutateMember(
	actorId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	academyId: string,
	action: 'add' | 'remove' | 'link',
	userId: string,
	role: string,
	teacherId: string
): { status: 400 | 403; error: string } | null {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !actorId)
		return { status: 403, error: '멤버 관리 권한이 없습니다.' };
	if (!userId || userId.length > 128)
		return { status: 400, error: '사용자 ID(128자 이내)를 입력하세요.' };
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(actorId, selected);
		if (!actor || actor.role !== 'super_admin')
			return { status: 403, error: '멤버 관리 권한이 없습니다.' };
		if (!db.prepare('SELECT id FROM academies WHERE id=?').get(academyId))
			return { status: 400, error: '학원을 찾을 수 없습니다.' };
		const member = db
			.prepare('SELECT role FROM memberships WHERE academy_id=? AND user_id=?')
			.get(academyId, userId);
		if (action === 'remove') {
			if (!member) return { status: 400, error: '멤버십을 찾을 수 없습니다.' };
			if (
				member.role === 'super_admin' &&
				!db
					.prepare(
						"SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.academy_id=? AND m.role='super_admin' AND m.user_id<>?"
					)
					.get(academyId, userId)
			)
				return {
					status: 400,
					error: '이 학원의 마지막 전체관리자(super_admin) 멤버십은 삭제할 수 없습니다.'
				};
			const result = db
				.prepare('DELETE FROM memberships WHERE academy_id=? AND user_id=?')
				.run(academyId, userId);
			if (result.changes !== 1) throw new Error('Membership delete did not affect one row');
		} else {
			if (!db.prepare('SELECT id FROM users WHERE id=?').get(userId))
				return { status: 400, error: '등록된 사용자 ID가 아닙니다.' };
			if (action === 'add') {
				if (!['academy_admin', 'office', 'teacher', 'parent'].includes(role))
					return { status: 400, error: '허용되지 않은 역할입니다.' };
				if (member) return { status: 400, error: '이미 이 학원에 대한 멤버십이 있습니다.' };
			} else if (member?.role !== 'teacher') {
				return { status: 400, error: '강사(teacher) 멤버십만 강사 프로필을 연결할 수 있습니다.' };
			}
			const linkedId = action === 'link' || role === 'teacher' ? teacherId : '';
			if (linkedId) {
				if (
					!db
						.prepare('SELECT id FROM teachers WHERE academy_id=? AND id=?')
						.get(academyId, linkedId)
				)
					return { status: 400, error: '이 학원의 강사 프로필이 아닙니다.' };
				if (
					db
						.prepare(
							'SELECT 1 FROM memberships WHERE academy_id=? AND linked_teacher_id=? AND user_id<>?'
						)
						.get(academyId, linkedId, userId)
				)
					return { status: 400, error: '이미 다른 멤버십에 연결된 강사입니다.' };
			}
			const result =
				action === 'add'
					? db
							.prepare(
								'INSERT INTO memberships (user_id,academy_id,role,linked_teacher_id) VALUES (?,?,?,?)'
							)
							.run(userId, academyId, role, linkedId || null)
					: db
							.prepare(
								'UPDATE memberships SET linked_teacher_id=? WHERE academy_id=? AND user_id=?'
							)
							.run(linkedId || null, academyId, userId);
			if (result.changes !== 1) throw new Error('Membership write did not affect one row');
		}
		db.exec('COMMIT');
		return null;
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

/** Public platform-level intake only. Never selects or creates an academy or identity. */
export function simulationCreateAcademyInquiry(input: AcademyInquiryCreateInput): 'ok' | 'invalid' {
	const validated = validateAcademyInquiryCreateInput(input);
	if (!validated.ok) return 'invalid';
	const fields = validated.fields;
	const now = new Date().toISOString();
	const db = getDatabase();
	// One SQLite statement is atomic, including failure in an insert trigger.
	const result = db
		.prepare(
			"INSERT INTO academy_inquiries(id,academy_name,contact_name,phone,email,region,memo,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'new',?,?)"
		)
		.run(
			randomUUID(),
			fields.academyName,
			fields.contactName,
			fields.phone,
			fields.email,
			fields.region,
			fields.memo ?? null,
			now,
			now
		);
	if (result.changes !== 1) throw new Error('Inquiry insert did not persist one row');
	return 'ok';
}

/** Only IDs issued by the local inquiry creation workflow are actionable. */
export function isLocalInquiryId(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
	);
}

export function simulationMarkInquiryContacted(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	inquiryId: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (!isLocalInquiryId(inquiryId)) return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		const result = db
			.prepare(
				"UPDATE academy_inquiries SET status='contacted',updated_at=? WHERE id=? AND status='new'"
			)
			.run(new Date().toISOString(), inquiryId);
		if (result.changes !== 1) {
			const exists = db.prepare('SELECT 1 FROM academy_inquiries WHERE id=?').get(inquiryId);
			db.exec('ROLLBACK');
			return exists ? 'conflict' : 'missing';
		}
		db.exec('COMMIT');
		return 'ok';
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}

export function simulationRejectInquiry(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	inquiryId: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (!isLocalInquiryId(inquiryId)) return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		const now = new Date().toISOString();
		const result = db
			.prepare(
				"UPDATE academy_inquiries SET status='rejected',processed_by_user_id=?,processed_at=?,updated_at=? WHERE id=? AND status IN ('new','contacted')"
			)
			.run(userId, now, now, inquiryId);
		if (result.changes !== 1) {
			const exists = db.prepare('SELECT 1 FROM academy_inquiries WHERE id=?').get(inquiryId);
			db.exec('ROLLBACK');
			return exists ? 'conflict' : 'missing';
		}
		db.exec('COMMIT');
		return 'ok';
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}

export function simulationApproveInquiryTrial(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	inquiryId: string,
	trialDays: number
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (!isLocalInquiryId(inquiryId) || !Number.isSafeInteger(trialDays) || trialDays < 1)
		return 'invalid';
	const now = new Date();
	const trialEndsAt = new Date(now);
	trialEndsAt.setDate(trialEndsAt.getDate() + trialDays);
	if (!Number.isFinite(trialEndsAt.getTime())) return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') return 'forbidden';
		const inquiry = db
			.prepare('SELECT status,academy_id,academy_name,email FROM academy_inquiries WHERE id=?')
			.get(inquiryId) as
			| { status: string; academy_id: string | null; academy_name: string; email: string }
			| undefined;
		if (!inquiry) return 'missing';
		if (!['new', 'contacted'].includes(inquiry.status) || inquiry.academy_id !== null)
			return 'conflict';
		const channel = validateInviteChannelFields('academy_admin', inquiry.email, '');
		if (!channel.ok || !inquiry.academy_name.trim()) return 'invalid';
		const academyId = insertSimulationAcademy(
			db,
			userId,
			inquiry.academy_name,
			'trial',
			trialEndsAt.toISOString()
		);
		const invite = db
			.prepare(
				"INSERT INTO local_academy_invites(id,academy_id,email,role,created_by_user_id,created_at,expires_at,status) VALUES (?,?,?,'academy_admin',?,?,?,'local_only')"
			)
			.run(
				randomUUID(),
				academyId,
				channel.fields.email!,
				userId,
				now.toISOString(),
				defaultInviteExpiresAt().toISOString()
			);
		if (invite.changes !== 1) throw new Error('Principal invite insert did not create one row');
		const updated = db
			.prepare(
				"UPDATE academy_inquiries SET status='trial',academy_id=?,trial_days=?,processed_by_user_id=?,processed_at=?,updated_at=? WHERE id=? AND status IN ('new','contacted') AND academy_id IS NULL"
			)
			.run(academyId, trialDays, userId, now.toISOString(), now.toISOString(), inquiryId);
		if (updated.changes !== 1) throw new Error('Trial approval did not update one inquiry');
		db.exec('COMMIT');
		return 'ok';
	} finally {
		if (db.isTransaction) db.exec('ROLLBACK');
	}
}

export function simulationApproveInquiryActive(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	inquiryId: string
): 'ok' | 'forbidden' | 'invalid' | 'missing' | 'conflict' | 'academy_missing' {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return 'forbidden';
	if (!isLocalInquiryId(inquiryId)) return 'invalid';
	const db = getDatabase();
	db.exec('BEGIN IMMEDIATE');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') {
			db.exec('ROLLBACK');
			return 'forbidden';
		}
		const inquiry = db
			.prepare('SELECT status,academy_id FROM academy_inquiries WHERE id=?')
			.get(inquiryId) as { status: string; academy_id: string | null } | undefined;
		if (!inquiry || inquiry.status !== 'trial' || !inquiry.academy_id) {
			db.exec('ROLLBACK');
			return inquiry ? 'conflict' : 'missing';
		}
		const academy = db.prepare('SELECT status FROM academies WHERE id=?').get(inquiry.academy_id);
		if (!academy || academy.status !== 'trial') {
			db.exec('ROLLBACK');
			return academy ? 'conflict' : 'academy_missing';
		}
		const now = new Date().toISOString();
		const updatedAcademy = db
			.prepare(
				"UPDATE academies SET status='active',trial_ends_at=NULL WHERE id=? AND status='trial'"
			)
			.run(inquiry.academy_id);
		const updatedInquiry = db
			.prepare(
				"UPDATE academy_inquiries SET status='approved',processed_by_user_id=?,processed_at=?,updated_at=? WHERE id=? AND status='trial' AND academy_id=?"
			)
			.run(userId, now, now, inquiryId, inquiry.academy_id);
		if (updatedAcademy.changes !== 1 || updatedInquiry.changes !== 1)
			throw new Error('Active approval did not update both rows');
		db.exec('COMMIT');
		return 'ok';
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}

type LocalInquiryRow = {
	id: string;
	academyName: string;
	contactName: string;
	phone: string;
	email: string;
	region: string;
	memo: string | null;
	status: AcademyInquiryStatus;
	trialDays: number | null;
	academyIdHex: string | null;
	linkedAcademyStatus: string | null;
	unlinked: number;
	localInviteExpiresAt: string | null;
	processedAt: string | null;
	createdAt: string;
};

function validInquiryDate(value: string | null): string | null {
	if (!value || !Number.isFinite(Date.parse(value))) return null;
	return new Date(value).toISOString();
}

/** Keep the existing demo-selected platform boundary, and recheck persisted authority. */
export function simulationInquiriesData(
	userId: string,
	selected: string | null | undefined,
	expectedRole: SimulationRole,
	statusFilter: AcademyInquiryStatus | null
) {
	if (selected !== 'academy-demo' || expectedRole !== 'super_admin' || !userId) return null;
	const db = getDatabase();
	db.exec('BEGIN');
	try {
		const actor = selectedSimulationMembership(userId, selected);
		if (!actor || actor.role !== 'super_admin') {
			db.exec('COMMIT');
			return null;
		}
		const rows = db
			.prepare(
				"SELECT i.id,i.academy_name AS academyName,i.contact_name AS contactName,i.phone,i.email,i.region,i.memo,i.status,i.trial_days AS trialDays,a.id AS academyIdHex,a.status AS linkedAcademyStatus,i.academy_id IS NULL AS unlinked,(SELECT inv.expires_at FROM local_academy_invites inv WHERE inv.academy_id=a.id AND inv.role='academy_admin' AND inv.email=i.email AND inv.status='local_only') AS localInviteExpiresAt,i.processed_at AS processedAt,i.created_at AS createdAt FROM academy_inquiries i LEFT JOIN academies a ON i.academy_id=a.id AND i.status IN ('trial','approved') AND a.status IN ('active','trial','inactive') WHERE i.status IN ('new','contacted','trial','approved','rejected') AND (? IS NULL OR i.status=?) AND julianday(i.created_at) IS NOT NULL ORDER BY julianday(i.created_at) DESC,i.id ASC LIMIT 200"
			)
			.all(statusFilter, statusFilter) as LocalInquiryRow[];
		const result = {
			localReadOnly: true,
			localMarkContacted: true,
			localReject: true,
			statusFilter,
			statusOptions: ['new', 'contacted', 'trial', 'approved', 'rejected'] as const,
			inviteAcceptOrigin: null,
			notice: null as string | null,
			noticeMessage: null as string | null,
			rows: rows.flatMap(({ linkedAcademyStatus, unlinked, localInviteExpiresAt, ...row }) => {
				const createdAt = validInquiryDate(row.createdAt);
				if (!createdAt) return [];
				return [
					{
						...row,
						canApproveTrial:
							(row.status === 'new' || row.status === 'contacted') &&
							unlinked === 1 &&
							isLocalInquiryId(row.id),
						canApproveActive:
							row.status === 'trial' && linkedAcademyStatus === 'trial' && isLocalInquiryId(row.id),
						canMarkContacted: row.status === 'new' && isLocalInquiryId(row.id),
						canReject:
							(row.status === 'new' || row.status === 'contacted') && isLocalInquiryId(row.id),
						createdAt,
						processedAt: validInquiryDate(row.processedAt),
						trialDays:
							row.trialDays !== null && Number.isSafeInteger(row.trialDays) && row.trialDays >= 1
								? row.trialDays
								: null,
						inviteToken: null,
						inviteExpiresAt: validInquiryDate(localInviteExpiresAt),
						inviteAcceptUrl: null
					}
				];
			})
		};
		db.exec('COMMIT');
		return result;
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}
