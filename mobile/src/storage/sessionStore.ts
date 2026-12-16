/**
 * In-memory and persistent session store for Klasio Mobile.
 * Preserves authenticated operator context and tokens across screens and app restarts.
 * Fully supports IAC v1 granular permissions and canonical role assignments.
 */

import { SecureTokenStore } from './secureTokenStore.ts';

export interface RoleScopeInfo {
  scopeType: string;
  campusId?: string | null;
  departmentId?: string | null;
  departmentCode?: string | null;
  programId?: string | null;
  classSectionId?: string | null;
}

export interface RoleAssignmentInfo {
  id?: string;
  roleTemplateCode: string;
  roleTemplateName: string;
  scopeType: string;
  departmentCode?: string;
  scopes?: RoleScopeInfo[];
  permissions?: string[];
  validFrom?: string;
  validUntil?: string | null;
}

export interface AuthorizationSnapshot {
  membership_id?: string | null;
  user_id?: string;
  institution_id?: string | null;
  authorization_version?: string;
  validated_at?: string;
  expires_at?: string;
  role_assignments?: RoleAssignmentInfo[];
  effective_permissions?: string[];
}

export interface AuthUser {
  id: string;
  institutionalId: string;
  email: string;
  fullName: string;
  role: 'STUDENT' | 'FACULTY' | 'ADMIN' | string;
  faceRegistrationState?: 'UNREGISTERED' | 'PENDING' | 'REGISTERED';
  institutionId?: string;
  membershipId?: string;
  authorizationVersion?: string;
  authorizationSnapshot?: AuthorizationSnapshot;
  permissions?: string[];
  roleAssignments?: RoleAssignmentInfo[];
}

export interface AuthSession {
  token: string;
  refreshToken?: string;
  expiresAt?: string;
  user: AuthUser;
}

const PERMISSION_ALIASES: Record<string, string[]> = {
  'attendance.session.start': ['attendance:scan'],
  'attendance:scan': ['attendance.session.start'],
  'attendance.session.finalize': ['attendance:finalize'],
  'attendance:finalize': ['attendance.session.finalize'],
  'attendance.session.view': ['attendance:view'],
  'attendance:view': ['attendance.session.view'],
  'attendance.session.create': ['attendance:create'],
  'attendance:create': ['attendance.session.create'],
  'attendance.session.cancel': ['attendance:cancel'],
  'attendance:cancel': ['attendance.session.cancel'],
  'attendance.mark.manual': ['attendance:mark'],
  'attendance:mark': ['attendance.mark.manual'],
  'attendance.amendment.request': ['attendance:amend'],
  'attendance:amend': ['attendance.amendment.request'],
  'attendance.amendment.approve': ['attendance:amend:approve'],
  'attendance:amend:approve': ['attendance.amendment.approve'],
  'attendance.candidate.review': ['attendance:review'],
  'attendance:review': ['attendance.candidate.review'],
  'reports.view': ['reports:view'],
  'reports:view': ['reports.view'],
  'reports.export': ['reports:export'],
  'reports:export': ['reports.export'],
  'biometrics.enroll.assisted': ['biometrics:enroll'],
  'biometrics:enroll': ['biometrics.enroll.assisted'],
  'biometrics.enroll.self': ['biometrics:enroll:self'],
  'biometrics:enroll:self': ['biometrics.enroll.self'],
  'biometrics.status.view': ['biometrics:status'],
  'biometrics:status': ['biometrics.status.view'],
  'delegation.create': ['delegation:create'],
  'delegation:create': ['delegation.create'],
  'delegation.approve': ['delegation:approve'],
  'delegation:approve': ['delegation.approve'],
  'delegation.revoke': ['delegation:revoke'],
  'delegation:revoke': ['delegation.revoke'],
};

let activeSession: AuthSession | null = null;
let isInitialized = false;
let initPromise: Promise<AuthSession | null> | null = null;
let sessionEpoch = 0;
let customDbOverride: any = null;

function shouldLogWarning(e: any): boolean {
  const msg = String(e?.message || '');
  if (msg.includes('expo-sqlite') || msg.includes('Cannot find module')) {
    return false;
  }
  if (e?.code === 'ERR_MODULE_NOT_FOUND') {
    return false;
  }
  if (process.env?.NODE_ENV === 'test') {
    return false;
  }
  return true;
}

async function getSessionDb() {
  if (customDbOverride) {
    return {
      async runAsync(sql: string, params: any[] = []): Promise<void> {
        if (typeof customDbOverride.runAsync === 'function') {
          return customDbOverride.runAsync(sql, params);
        }
        if (typeof customDbOverride.prepare === 'function') {
          customDbOverride.prepare(sql).run(...params);
          return;
        }
      },
      async getFirstAsync<T = any>(sql: string, params: any[] = []): Promise<T | null> {
        if (typeof customDbOverride.getFirstAsync === 'function') {
          return customDbOverride.getFirstAsync(sql, params);
        }
        if (typeof customDbOverride.prepare === 'function') {
          const row = customDbOverride.prepare(sql).get(...params);
          return (row as T) || null;
        }
        return null;
      },
    };
  }
  try {
    const { getDatabase } = await import('./database');
    const db = await getDatabase();
    return {
      async runAsync(sql: string, params: any[] = []): Promise<void> {
        await db.runAsync(sql, params);
      },
      async getFirstAsync<T = any>(sql: string, params: any[] = []): Promise<T | null> {
        return db.getFirstAsync(sql, params);
      },
    };
  } catch (err) {
    const { getDatabase } = await import('./database.ts');
    const db = await getDatabase();
    return {
      async runAsync(sql: string, params: any[] = []): Promise<void> {
        await db.runAsync(sql, params);
      },
      async getFirstAsync<T = any>(sql: string, params: any[] = []): Promise<T | null> {
        return db.getFirstAsync(sql, params);
      },
    };
  }
}

const sessionListeners = new Set<(session: AuthSession | null) => void>();

export const SessionStore = {
  subscribe(listener: (session: AuthSession | null) => void): () => void {
    sessionListeners.add(listener);
    return () => {
      sessionListeners.delete(listener);
    };
  },

  setDatabase(db: any): void {
    customDbOverride = db;
  },

  isInitialized(): boolean {
    return isInitialized;
  },

  resetMemoryForTesting(): void {
    activeSession = null;
    isInitialized = false;
    initPromise = null;
    sessionEpoch = 0;
  },

  async setSession(session: AuthSession | null): Promise<void> {
    sessionEpoch++;
    initPromise = null;
    activeSession = session;
    isInitialized = true;
    sessionListeners.forEach((listener) => {
      try {
        listener(session);
      } catch (err) {
        console.warn('[SessionStore] Listener callback error:', err);
      }
    });
    try {
      const db = await getSessionDb();
      if (session) {
        const user = session.user;
        const membershipId = user?.membershipId || 'default-membership';
        const snapshotJson = user?.authorizationSnapshot
          ? JSON.stringify(user.authorizationSnapshot)
          : JSON.stringify({
              membership_id: membershipId,
              user_id: user?.id,
              institution_id: user?.institutionId,
              authorization_version: user?.authorizationVersion || 'v1.0',
              role_assignments: user?.roleAssignments,
              effective_permissions: user?.permissions,
            });
        const authVersion = user?.authorizationVersion || 'v1.0';
        const nowIso = new Date().toISOString();
        const tokenExpiresAt =
          session.expiresAt ||
          new Date(Date.now() + 30 * 60 * 1000).toISOString();
        const snapshotExpiresAt =
          user?.authorizationSnapshot?.expires_at ||
          new Date(Date.now() + 7 * 86400000).toISOString();

        await SecureTokenStore.saveTokens(session.token, session.refreshToken);

        await db.runAsync(
          `INSERT OR REPLACE INTO local_auth_session (
             id, token, user_json, membership_id, authorization_snapshot_json,
             authorization_version, last_server_validation_at, token_expires_at, snapshot_expires_at, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            'REDACTED_IN_SECURESTORE',
            JSON.stringify(session.user),
            membershipId,
            snapshotJson,
            authVersion,
            nowIso,
            tokenExpiresAt,
            snapshotExpiresAt,
            nowIso,
          ]
        );
      } else {
        await SecureTokenStore.clearTokens();
        await db.runAsync('DELETE FROM local_auth_session WHERE id = 1;');
      }
    } catch (e: any) {
      if (shouldLogWarning(e)) {
        console.warn('[SessionStore] setSession storage warning:', e?.message || e);
      }
    }
  },

  async initFromStorage(): Promise<AuthSession | null> {
    if (initPromise) {
      return initPromise;
    }
    initPromise = (async () => {
      const epoch = ++sessionEpoch;
      try {
        const db = await getSessionDb();
        const row = await db.getFirstAsync<{
          token: string;
          user_json: string;
          membership_id?: string;
          authorization_snapshot_json?: string;
          authorization_version?: string;
          token_expires_at?: string;
        }>(
          'SELECT token, user_json, membership_id, authorization_snapshot_json, authorization_version, token_expires_at FROM local_auth_session WHERE id = 1;'
        );
        // If clearSession or setSession occurred while this read was in flight, discard results
        if (sessionEpoch !== epoch) {
          return activeSession;
        }
        isInitialized = true;
        if (row?.user_json) {
          const secureTokens = await SecureTokenStore.getTokens();
          const isAccessExpired = Boolean(
            row.token_expires_at && new Date(row.token_expires_at).getTime() <= Date.now()
          );
          if (isAccessExpired && !secureTokens.refreshToken) {
            await SecureTokenStore.clearTokens();
            await db.runAsync('DELETE FROM local_auth_session WHERE id = 1;');
            activeSession = null;
            return null;
          }
          const resolvedToken =
            secureTokens.accessToken ||
            (row.token && row.token !== 'REDACTED_IN_SECURESTORE' ? row.token : null);
          if (!resolvedToken && !secureTokens.refreshToken) {
            activeSession = null;
            return null;
          }
          const parsedUser = JSON.parse(row.user_json);
          if (row.membership_id) parsedUser.membershipId = row.membership_id;
          if (row.authorization_version) parsedUser.authorizationVersion = row.authorization_version;
          if (row.authorization_snapshot_json) {
            try {
              parsedUser.authorizationSnapshot = JSON.parse(row.authorization_snapshot_json);
            } catch {}
          }
          activeSession = {
            token: resolvedToken || '',
            refreshToken: secureTokens.refreshToken ?? undefined,
            expiresAt: row.token_expires_at ?? undefined,
            user: parsedUser,
          };
          sessionListeners.forEach((listener) => {
            try {
              listener(activeSession);
            } catch (err) {
              console.warn('[SessionStore] Listener callback error:', err);
            }
          });
          return activeSession;
        }
        activeSession = null;
      } catch (e: any) {
        if (sessionEpoch === epoch) {
          isInitialized = true;
          activeSession = null;
        }
        if (shouldLogWarning(e)) {
          console.error('[SessionStore] initFromStorage error:', e?.message || e);
        }
      } finally {
        initPromise = null;
      }
      return activeSession;
    })();
    return initPromise;
  },

  getMembershipId(): string | undefined {
    return activeSession?.user?.membershipId;
  },

  getAuthorizationSnapshot(): AuthorizationSnapshot | null {
    return activeSession?.user?.authorizationSnapshot ?? null;
  },

  getEffectivePermissions(): string[] {
    return activeSession?.user?.permissions ?? [];
  },

  getSession(): AuthSession | null {
    return activeSession;
  },

  getToken(): string | undefined {
    return activeSession?.token;
  },

  getRefreshToken(): string | undefined {
    return activeSession?.refreshToken;
  },

  getUser(): AuthUser | null {
    return activeSession?.user ?? null;
  },

  hasPermission(permissionCode: string): boolean {
    const permissions = activeSession?.user?.permissions;
    if (!permissions || !Array.isArray(permissions) || !permissionCode) {
      return false;
    }
    const normalizedTarget = permissionCode.trim().toLowerCase();
    const hasDirectMatch = permissions.some(
      (p) => typeof p === 'string' && p.trim().toLowerCase() === normalizedTarget
    );
    if (hasDirectMatch) {
      return true;
    }
    const aliases = PERMISSION_ALIASES[permissionCode] || PERMISSION_ALIASES[normalizedTarget];
    if (aliases) {
      const normalizedAliases = aliases.map((a) => a.toLowerCase());
      return permissions.some(
        (p) => typeof p === 'string' && normalizedAliases.includes(p.trim().toLowerCase())
      );
    }
    return false;
  },

  hasAnyRole(roles: string[]): boolean {
    if (!roles || !Array.isArray(roles) || roles.length === 0 || !activeSession?.user) {
      return false;
    }
    const targetRoles = new Set(roles.map((r) => r.trim().toUpperCase()));

    // 1. Check user.roleAssignments
    const assignments = activeSession.user.roleAssignments;
    if (Array.isArray(assignments)) {
      for (const assignment of assignments) {
        if (assignment?.roleTemplateCode && targetRoles.has(assignment.roleTemplateCode.trim().toUpperCase())) {
          return true;
        }
      }
    }

    // 2. Fallback check user.role
    const legacyRole = activeSession.user.role;
    if (legacyRole && targetRoles.has(legacyRole.trim().toUpperCase())) {
      return true;
    }

    return false;
  },

  _hasExplicitPermissions(): boolean {
    return Array.isArray(activeSession?.user?.permissions);
  },

  canScanAttendance(): boolean {
    if (this._hasExplicitPermissions()) {
      return this.hasPermission('attendance.session.start') || this.hasPermission('attendance:scan');
    }
    return this.hasAnyRole(['FACULTY', 'TEACHING_ASSISTANT', 'CLASS_ADVISOR']);
  },

  canAccessAdmin(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('institution.view') ||
        this.hasPermission('institution.manage') ||
        this.hasPermission('campus.view') ||
        this.hasPermission('campus.manage') ||
        this.hasPermission('academic_structure.view') ||
        this.hasPermission('access_control.assign_role')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'CAMPUS_ADMIN',
      'ACCESS_ADMIN',
      'IT_ADMIN',
      'PRIVACY_BIOMETRIC_OFFICER',
      'PRIVACY_BIOMETRIC_GOVERNANCE',
      'DEPARTMENT_HEAD',
      'DEPARTMENT_HEAD_COORDINATOR',
      'ACADEMIC_REGISTRAR',
      'PROGRAM_COORDINATOR',
      'TIMETABLE_COORDINATOR',
      'ADMISSIONS_OFFICER',
      'ENROLLMENT_OFFICER',
      'STUDENT_RECORDS_OFFICER',
    ]);
  },

  canManagePeople(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('membership.view') ||
        this.hasPermission('membership.invite') ||
        this.hasPermission('membership.manage') ||
        this.hasPermission('role_assignment.view') ||
        this.hasPermission('student_records.update')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'CAMPUS_ADMIN',
      'ACCESS_ADMIN',
      'DEPARTMENT_HEAD',
      'DEPARTMENT_HEAD_COORDINATOR',
      'ACADEMIC_REGISTRAR',
      'STUDENT_RECORDS_OFFICER',
    ]);
  },

  canManageAccessControl(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('role_assignment.create') ||
        this.hasPermission('role_assignment.revoke') ||
        this.hasPermission('security.policy.manage')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'ACCESS_ADMIN',
    ]);
  },

  canManageAcademics(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('academic_structure.view') ||
        this.hasPermission('academic_structure.create') ||
        this.hasPermission('academic_structure.update')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'CAMPUS_ADMIN',
      'ACADEMIC_REGISTRAR',
      'DEPARTMENT_HEAD',
      'DEPARTMENT_HEAD_COORDINATOR',
      'PROGRAM_COORDINATOR',
      'TIMETABLE_COORDINATOR',
    ]);
  },

  canEnrollStudents(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('student_enrollment.create') ||
        this.hasPermission('membership.invite')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'ACADEMIC_REGISTRAR',
      'DEPARTMENT_HEAD',
      'FACULTY',
    ]);
  },

  canEditAcademics(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('academic_structure.create') ||
        this.hasPermission('academic_structure.update')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'CAMPUS_ADMIN',
      'ACADEMIC_REGISTRAR',
    ]);
  },

  canManageSettings(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('institution.manage') ||
        this.hasPermission('technical_settings.manage') ||
        this.hasPermission('security.policy.manage') ||
        this.hasPermission('biometrics.policy.manage')
      );
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'IT_ADMIN',
      'PRIVACY_BIOMETRIC_OFFICER',
      'PRIVACY_BIOMETRIC_GOVERNANCE',
    ]);
  },

  canViewReports(): boolean {
    if (this._hasExplicitPermissions()) {
      return this.hasPermission('reports.view') || this.hasPermission('reports.export');
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'CAMPUS_ADMIN',
      'DEPARTMENT_HEAD',
      'DEPARTMENT_HEAD_COORDINATOR',
      'FACULTY',
      'ATTENDANCE_AUDITOR',
      'INSTITUTIONAL_AUDITOR',
      'CLASS_ADVISOR',
    ]);
  },

  canExportReports(): boolean {
    if (this._hasExplicitPermissions()) {
      return this.hasPermission('reports.export');
    }
    return this.hasAnyRole([
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'DEPARTMENT_HEAD',
      'DEPARTMENT_HEAD_COORDINATOR',
      'FACULTY',
      'ATTENDANCE_AUDITOR',
      'INSTITUTIONAL_AUDITOR',
    ]);
  },

  canConductAssistedEnrollment(): boolean {
    if (this._hasExplicitPermissions()) {
      return this.hasPermission('biometrics.enroll.assisted');
    }
    return this.hasAnyRole([
      'BIOMETRIC_ENROLLMENT_OFFICER',
      'ADMIN',
      'INSTITUTION_OWNER',
      'CENTRAL_INSTITUTION_ADMIN',
      'FACULTY',
    ]);
  },

  canManageDelegations(): boolean {
    if (this._hasExplicitPermissions()) {
      return (
        this.hasPermission('delegation.create') ||
        this.hasPermission('delegation.approve') ||
        this.hasPermission('role.delegate') ||
        this.canApproveDelegation()
      );
    }
    return this.hasAnyRole([
      'FACULTY',
      'DEPARTMENT_HEAD',
      'DEPARTMENT_HEAD_COORDINATOR',
      'ADMIN',
      'CENTRAL_INSTITUTION_ADMIN',
      'CAMPUS_ADMIN',
    ]);
  },

  canViewClasses(): boolean {
    if (this._hasExplicitPermissions()) {
      return this.canScanAttendance() || this.hasPermission('academic_structure.view');
    }
    return this.canScanAttendance() || this.hasAnyRole(['FACULTY', 'TEACHING_ASSISTANT', 'CLASS_ADVISOR']);
  },

  isDualRole(): boolean {
    return this.canAccessAdmin() && this.canScanAttendance();
  },

  canApproveDelegation(): boolean {
    if (this._hasExplicitPermissions()) {
      return this.hasPermission('delegation.approve') || this.hasPermission('delegation:approve');
    }
    return this.hasAnyRole(['DEPARTMENT_HEAD', 'DEPARTMENT_HEAD_COORDINATOR', 'ADMIN', 'CENTRAL_INSTITUTION_ADMIN', 'CAMPUS_ADMIN']);
  },

  async hasPendingSync(userId?: string): Promise<number> {
    try {
      const db = await getSessionDb();
      const row = userId
        ? await db.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) as count FROM sync_queue WHERE sync_status = 'PENDING' AND actor_user_id = ?;",
            [userId]
          )
        : await db.getFirstAsync<{ count: number }>(
            "SELECT COUNT(*) as count FROM sync_queue WHERE sync_status = 'PENDING';"
          );
      return row?.count ?? 0;
    } catch (e) {
      return 0;
    }
  },

  async clearSession(preservePendingSync: boolean = true): Promise<void> {
    sessionEpoch++;
    initPromise = null;
    activeSession = null;
    isInitialized = true;
    try {
      await SecureTokenStore.clearTokens();
    } catch (e: any) {
      if (shouldLogWarning(e)) {
        console.warn('[SessionStore] secure token cleanup warning:', e?.message || e);
      }
    }

    try {
      const db = await getSessionDb();
      const tablesToClear = [
        'local_auth_session',
        // Clear every server-derived cache so the next account must fetch a
        // fresh view using its own authorization context.
        'cached_rosters',
        'cached_embeddings',
        'cached_notifications',
        'cached_student_attendance',
        'cached_student_subject_history',
        'cached_student_requests',
      ];
      for (const table of tablesToClear) {
        try {
          const where = table === 'local_auth_session' ? ' WHERE id = 1' : '';
          await db.runAsync(`DELETE FROM ${table}${where};`);
        } catch (e: any) {
          if (shouldLogWarning(e)) {
            console.warn(`[SessionStore] Could not clear ${table}:`, e?.message || e);
          }
        }
      }
      // Offline attendance and amendment writes are intentionally preserved
      // until sync; they are user work, not disposable cached server data.
      if (!preservePendingSync) {
        await db.runAsync("DELETE FROM sync_queue WHERE sync_status = 'PENDING';");
      }
    } catch (e: any) {
      if (shouldLogWarning(e)) console.warn('[SessionStore] local data cleanup warning:', e?.message || e);
    }
    sessionListeners.forEach((listener) => {
      try {
        listener(null);
      } catch (err) {
        console.warn('[SessionStore] Listener callback error:', err);
      }
    });
  },

  clear(): void {
    activeSession = null;
    isInitialized = true;
    this.clearSession(true).catch(() => {});
  },
};
