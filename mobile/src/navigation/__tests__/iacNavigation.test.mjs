// mobile/src/navigation/__tests__/iacNavigation.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

function resolveTargetRoute(user) {
  const role = user?.role ? user.role.toUpperCase() : '';
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];

  if (role === 'STUDENT' || (perms.some(p => p === 'biometrics.enroll.self') && !perms.some(p => p === 'attendance.session.start'))) {
    return '/(student)';
  }
  if (
    role === 'ADMIN' ||
    perms.some(p => p.startsWith('institution.') || p.startsWith('campus.') || p.startsWith('access_control.'))
  ) {
    return '/(admin)';
  }
  if (perms.some(p => p === 'attendance.session.start' || p === 'attendance.session.create') || role === 'FACULTY') {
    return '/(faculty)';
  }
  if (perms.some(p => p.startsWith('academic_structure.'))) {
    return '/(admin)';
  }
  return '/(faculty)';
}

describe('IAC v1 Dynamic Route Resolution', () => {
  it('routes to admin for governance permissions', () => {
    assert.equal(resolveTargetRoute({ permissions: ['institution.view'] }), '/(admin)');
  });
  it('routes to faculty for attendance conduct permissions', () => {
    assert.equal(resolveTargetRoute({ permissions: ['attendance.session.start'] }), '/(faculty)');
  });
  it('routes dual-role faculty with department authority to faculty home first', () => {
    assert.equal(
      resolveTargetRoute({
        permissions: ['academic_structure.view', 'attendance.session.start'],
      }),
      '/(faculty)'
    );
  });
  it('routes pure academic coordinators without session conduct to admin', () => {
    assert.equal(
      resolveTargetRoute({
        permissions: ['academic_structure.view'],
      }),
      '/(admin)'
    );
  });
  it('routes to student for self-enrollment permission', () => {
    assert.equal(resolveTargetRoute({ permissions: ['biometrics.enroll.self'] }), '/(student)');
  });
  it('routes student s2 with attendance view and amendment permissions to student workspace', () => {
    assert.equal(
      resolveTargetRoute({
        role: 'STUDENT',
        permissions: [
          'attendance.session.view',
          'attendance.amendment.request',
          'biometrics.enroll.self',
          'student_records.view',
        ],
      }),
      '/(student)'
    );
  });
  it('routes admin-tier users who also hold attendance.session.start to admin', () => {
    assert.equal(
      resolveTargetRoute({
        role: 'ADMIN',
        permissions: ['institution.manage', 'attendance.session.start'],
      }),
      '/(admin)'
    );
  });
  it('falls back to legacy role if permissions empty', () => {
    assert.equal(resolveTargetRoute({ role: 'ADMIN', permissions: [] }), '/(admin)');
    assert.equal(resolveTargetRoute({ role: 'STUDENT', permissions: [] }), '/(student)');
    assert.equal(resolveTargetRoute({ role: 'FACULTY', permissions: [] }), '/(faculty)');
  });
});
