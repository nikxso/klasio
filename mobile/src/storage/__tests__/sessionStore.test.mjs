process.env.NODE_ENV = 'test';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SessionStore } from '../sessionStore.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read database.ts SCHEMA_SQL for SQLite in-memory testing
const dbTsContent = readFileSync(join(__dirname, '../database.ts'), 'utf-8');
const schemaMatch = dbTsContent.match(/export const SCHEMA_SQL = `([\s\S]*?)`;/);
assert(schemaMatch, 'SCHEMA_SQL must be present in database.ts');
const schemaSql = schemaMatch[1];

function createInMemoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  return db;
}

describe('SessionStore IAC v1', () => {
  beforeEach(() => {
    SessionStore.clear();
  });

  it('evaluates granular permissions correctly', async () => {
    await SessionStore.setSession({
      token: 'mock_token',
      user: {
        id: 'user_123',
        institutionalId: 'prof_alan',
        email: 'alan@klasio.edu',
        fullName: 'Dr. Alan Turing',
        role: 'FACULTY',
        permissions: ['attendance.session.start', 'attendance.candidate.review', 'attendance.session.finalize'],
        roleAssignments: [
          {
            roleTemplateCode: 'FACULTY',
            roleTemplateName: 'Faculty',
            scopeType: 'DEPARTMENT',
            departmentCode: 'CSE',
          },
        ],
      },
    });

    assert.equal(SessionStore.hasPermission('attendance.session.start'), true);
    assert.equal(SessionStore.hasPermission('institution.manage'), false);
    assert.equal(SessionStore.canScanAttendance(), true);
    assert.equal(SessionStore.hasAnyRole(['FACULTY', 'DEPARTMENT_HEAD']), true);
  });

  it('supports legacy permission mappings and aliases bidirectionally', async () => {
    // Session with legacy dot-notation permissions
    await SessionStore.setSession({
      token: 'mock_token_1',
      user: {
        id: 'user_1',
        institutionalId: 'prof_1',
        email: 'prof1@klasio.edu',
        fullName: 'Prof One',
        role: 'FACULTY',
        permissions: ['attendance.session.start', 'delegation.approve'],
      },
    });

    // Alias mapping checks: asking for colon format when dot format is stored
    assert.equal(SessionStore.hasPermission('attendance:scan'), true);
    assert.equal(SessionStore.hasPermission('delegation:approve'), true);

    // Now test session with colon format stored
    await SessionStore.setSession({
      token: 'mock_token_2',
      user: {
        id: 'user_2',
        institutionalId: 'prof_2',
        email: 'prof2@klasio.edu',
        fullName: 'Prof Two',
        role: 'FACULTY',
        permissions: ['attendance:scan', 'delegation:approve'],
      },
    });

    // Asking for dot format when colon format is stored
    assert.equal(SessionStore.hasPermission('attendance.session.start'), true);
    assert.equal(SessionStore.hasPermission('delegation.approve'), true);
  });

  it('evaluates hasAnyRole with case-insensitivity and role assignments', async () => {
    await SessionStore.setSession({
      token: 'mock_token_roles',
      user: {
        id: 'user_dept_head',
        institutionalId: 'dh_ada',
        email: 'ada@klasio.edu',
        fullName: 'Dr. Ada Lovelace',
        role: 'FACULTY',
        roleAssignments: [
          {
            roleTemplateCode: 'DEPARTMENT_HEAD',
            roleTemplateName: 'Department Head',
            scopeType: 'DEPARTMENT',
            departmentCode: 'CSE',
          },
        ],
      },
    });

    assert.equal(SessionStore.hasAnyRole(['department_head']), true);
    assert.equal(SessionStore.hasAnyRole(['DEPARTMENT_HEAD']), true);
    assert.equal(SessionStore.hasAnyRole(['FACULTY', 'STUDENT']), true); // matches user.role 'FACULTY'
    assert.equal(SessionStore.hasAnyRole(['CAMPUS_ADMIN', 'CENTRAL_INSTITUTION_ADMIN']), false);
  });

  it('evaluates canScanAttendance and canApproveDelegation helper methods', async () => {
    // 1. Department Head with delegation approval permission
    await SessionStore.setSession({
      token: 'token_dh',
      user: {
        id: 'u_dh',
        institutionalId: 'id_dh',
        email: 'dh@klasio.edu',
        fullName: 'Dept Head User',
        role: 'FACULTY',
        permissions: ['delegation.approve'],
        roleAssignments: [
          {
            roleTemplateCode: 'DEPARTMENT_HEAD',
            roleTemplateName: 'Department Head',
            scopeType: 'DEPARTMENT',
            departmentCode: 'ECE',
          },
        ],
      },
    });

    assert.equal(SessionStore.canScanAttendance(), false); // explicit permissions list governs; delegation.approve does not grant attendance.session.start
    assert.equal(SessionStore.canApproveDelegation(), true); // has delegation.approve

    // 2. Central Admin without attendance scan permission
    await SessionStore.setSession({
      token: 'token_admin',
      user: {
        id: 'u_admin',
        institutionalId: 'id_admin',
        email: 'admin@klasio.edu',
        fullName: 'Central Administrator',
        role: 'ADMIN',
        permissions: ['institution.manage'],
        roleAssignments: [
          {
            roleTemplateCode: 'CENTRAL_INSTITUTION_ADMIN',
            roleTemplateName: 'Central Institution Admin',
            scopeType: 'INSTITUTION',
          },
        ],
      },
    });

    assert.equal(SessionStore.canScanAttendance(), false);
    assert.equal(SessionStore.canApproveDelegation(), false); // explicit permissions list governs; institution.manage does not grant delegation.approve

    // 3. Student
    await SessionStore.setSession({
      token: 'token_student',
      user: {
        id: 'u_student',
        institutionalId: '21CS042',
        email: 'student@klasio.edu',
        fullName: 'Student User',
        role: 'STUDENT',
        permissions: ['attendance.self.view'],
      },
    });

    assert.equal(SessionStore.canScanAttendance(), false);
    assert.equal(SessionStore.canApproveDelegation(), false);
  });

  it('handles null, undefined, and empty session states gracefully', () => {
    SessionStore.clear();

    assert.equal(SessionStore.getSession(), null);
    assert.equal(SessionStore.getUser(), null);
    assert.equal(SessionStore.getToken(), undefined);
    assert.equal(SessionStore.hasPermission('attendance.session.start'), false);
    assert.equal(SessionStore.hasAnyRole(['FACULTY']), false);
    assert.equal(SessionStore.canScanAttendance(), false);
    assert.equal(SessionStore.canApproveDelegation(), false);
  });

  it('persists and restores full IAC v1 session in SQLite across restarts', async () => {
    const db = createInMemoryDb();
    SessionStore.setDatabase(db);

    const fullSession = {
      token: 'persistent_jwt_xyz',
      user: {
        id: 'usr_persisted_999',
        institutionalId: 'EMP_777',
        email: 'hopper@klasio.edu',
        fullName: 'Admiral Grace Hopper',
        role: 'FACULTY',
        faceRegistrationState: 'REGISTERED',
        institutionId: 'inst_mit_01',
        permissions: [
          'attendance.session.start',
          'attendance.candidate.review',
          'attendance.session.finalize',
          'delegation.approve',
        ],
        roleAssignments: [
          {
            roleTemplateCode: 'DEPARTMENT_HEAD',
            roleTemplateName: 'Department Head',
            scopeType: 'DEPARTMENT',
            departmentCode: 'NAV_COMP',
            validFrom: '2026-01-01T00:00:00Z',
            validUntil: '2026-12-31T23:59:59Z',
          },
        ],
      },
    };

    // 1. Save session to SQLite
    await SessionStore.setSession(fullSession);

    // 2. Clear in-memory session to simulate application restart
    SessionStore.resetMemoryForTesting();
    assert.equal(SessionStore.getSession(), null);

    // 3. Restore from SQLite storage
    const restored = await SessionStore.initFromStorage();
    assert.ok(restored, 'Restored session must not be null');
    assert.equal(restored.token, fullSession.token);
    assert.equal(restored.user.id, fullSession.user.id);
    assert.equal(restored.user.institutionalId, fullSession.user.institutionalId);
    assert.equal(restored.user.email, fullSession.user.email);
    assert.equal(restored.user.fullName, fullSession.user.fullName);
    assert.equal(restored.user.role, fullSession.user.role);
    assert.equal(restored.user.faceRegistrationState, 'REGISTERED');
    assert.equal(restored.user.institutionId, 'inst_mit_01');
    assert.deepEqual(restored.user.permissions, fullSession.user.permissions);
    assert.deepEqual(restored.user.roleAssignments, fullSession.user.roleAssignments);

    // Helper methods work on restored session
    assert.equal(SessionStore.hasPermission('attendance.session.start'), true);
    assert.equal(SessionStore.canScanAttendance(), true);
    assert.equal(SessionStore.canApproveDelegation(), true);
    assert.equal(SessionStore.hasAnyRole(['DEPARTMENT_HEAD']), true);

    // 4. Clear session and ensure DB row is removed and listeners notified
    let notifiedSession = 'not_called';
    const unsub = SessionStore.subscribe((s) => {
      notifiedSession = s;
    });

    await SessionStore.clearSession(true);
    assert.equal(notifiedSession, null, 'clearSession must notify listeners with null');
    assert.equal(SessionStore.isInitialized(), true, 'isInitialized must be true after clearSession');
    unsub();

    SessionStore.resetMemoryForTesting();
    const afterClear = await SessionStore.initFromStorage();
    assert.equal(afterClear, null);

    // Reset database override after test
    SessionStore.setDatabase(null);
  });

  it('isolates hasPendingSync(userId) per actor_user_id and wipes user-scoped caches on clearSession', async () => {
    const db = createInMemoryDb();
    db.prepare(
      "INSERT INTO sync_queue (client_session_uuid, operation_type, endpoint_path, payload_json, actor_user_id, sync_status, created_at, updated_at) VALUES ('s-a', 'SESSION_SYNC', '/api/v1/sessions', '{}', 'user-a', 'PENDING', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z');"
    ).run();
    db.prepare(
      "INSERT INTO sync_queue (client_session_uuid, operation_type, endpoint_path, payload_json, actor_user_id, sync_status, created_at, updated_at) VALUES ('s-b', 'SESSION_SYNC', '/api/v1/sessions', '{}', 'user-b', 'PENDING', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z');"
    ).run();
    db.prepare(
      "INSERT INTO cached_notifications (id, recipient_user_id, category, priority, title, message, created_at) VALUES ('n-1', 'user-a', 'SYSTEM', 'NORMAL', 'Title', 'Body', '2026-11-28T00:00:00Z');"
    ).run();

    SessionStore.setDatabase(db);
    await SessionStore.setSession({
      token: 'jwt-user-a',
      refreshToken: 'ref-user-a',
      user: {
        id: 'user-a',
        institutionalId: 'FAC-A',
        email: 'a@klasio.edu',
        fullName: 'User A',
        role: 'FACULTY',
      },
    });

    assert.equal(await SessionStore.hasPendingSync('user-a'), 1);
    assert.equal(await SessionStore.hasPendingSync('user-b'), 1);
    assert.equal(await SessionStore.hasPendingSync('user-c'), 0);

    // Token must not be stored in plaintext in SQLite local_auth_session
    const authRow = db.prepare('SELECT token FROM local_auth_session WHERE id = 1;').get();
    assert.equal(authRow.token, 'REDACTED_IN_SECURESTORE');

    await SessionStore.clearSession(true);

    const notifCount = db.prepare('SELECT COUNT(*) as c FROM cached_notifications;').get().c;
    assert.equal(notifCount, 0, 'User-scoped cached_notifications must be wiped on clearSession');
    // Pending sync items remain preserved for user-a
    assert.equal(await SessionStore.hasPendingSync('user-a'), 1);
    SessionStore.setDatabase(null);
  });

  it('retains refreshToken and restores expired session on initFromStorage', async () => {
    const db = createInMemoryDb();
    SessionStore.setDatabase(db);

    await SessionStore.setSession({
      token: 'expired-jwt',
      refreshToken: 'valid-refresh-token',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      user: {
        id: 'user-exp',
        institutionalId: 'FAC-EXP',
        email: 'exp@klasio.edu',
        fullName: 'Expired User',
        role: 'FACULTY',
        permissions: ['attendance.session.start'],
      },
    });

    SessionStore.resetMemoryForTesting();
    const restored = await SessionStore.initFromStorage();

    assert.ok(restored, 'Expired session with refresh token must still restore');
    assert.equal(SessionStore.getRefreshToken(), 'valid-refresh-token');
    assert.equal(SessionStore.getUser()?.id, 'user-exp');
    assert.equal(SessionStore.canManageAcademics(), false);
    SessionStore.setDatabase(null);
  });

  it('clears expired session on initFromStorage when no refreshToken exists', async () => {
    const db = createInMemoryDb();
    SessionStore.setDatabase(db);

    await SessionStore.setSession({
      token: 'expired-jwt-no-refresh',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      user: {
        id: 'user-noref',
        institutionalId: 'STU-1',
        email: 'noref@klasio.edu',
        fullName: 'No Refresh User',
        role: 'STUDENT',
      },
    });

    SessionStore.resetMemoryForTesting();
    const restored = await SessionStore.initFromStorage();

    assert.equal(restored, null);
    assert.equal(SessionStore.getUser(), null);
    SessionStore.setDatabase(null);
  });
});
