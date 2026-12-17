"""Phase 3 security hardening regression tests."""

from datetime import date, datetime, timedelta, timezone
import uuid
import pytest
from fastapi import APIRouter, Depends
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.core.permissions import require_permission
from src.core.security import create_access_token, get_password_hash
from src.main import app
from src.models.access_control import (
    AssignmentStatus,
    AuditOutcome,
    AuthorizationAudit,
    Campus,
    CampusStatus,
    DEFAULT_INSTITUTION_ID,
    Delegation,
    DelegationLifecycleStatus,
    DelegationType,
    Institution,
    InstitutionMembership,
    InstitutionStatus,
    MembershipStatus,
    RoleAssignment,
    RoleAssignmentScope,
    RoleScopeType,
    RoleTemplate,
)
from src.models.academic import AcademicTerm, ClassSection, Department, Subject
from src.models.assignment import TeachingAssignment
from src.models.attendance import AttendanceSession, StudentAttendanceRequest
from src.models.user import AccountStatus, User, UserRole
from src.services.authorization_evaluator import AuthorizationEvaluator


phase3_test_router = APIRouter(prefix="/test-phase3", tags=["Phase 3 Security Tests"])


@phase3_test_router.get("/sessions/{session_id}")
async def read_session_guard(
    session_id: uuid.UUID,
    user: User = Depends(require_permission("attendance.session.view")),
):
    return {"ok": True, "session_id": str(session_id)}


@phase3_test_router.get("/delegations/{delegation_id}")
async def read_delegation_guard(
    delegation_id: uuid.UUID,
    user: User = Depends(require_permission("delegation.approve")),
):
    return {"ok": True, "delegation_id": str(delegation_id)}


@phase3_test_router.get("/requests/{request_id}")
async def read_request_guard(
    request_id: uuid.UUID,
    user: User = Depends(require_permission("attendance.amendment.approve")),
):
    return {"ok": True, "request_id": str(request_id)}


app.include_router(phase3_test_router)


async def _grant_role(
    db: AsyncSession,
    user: User,
    institution_id: uuid.UUID,
    template_code: str,
) -> InstitutionMembership:
    mem = (
        await db.execute(
            select(InstitutionMembership).where(
                InstitutionMembership.user_id == user.id,
                InstitutionMembership.institution_id == institution_id,
            )
        )
    ).scalar_one_or_none()
    if not mem:
        mem = InstitutionMembership(
            institution_id=institution_id,
            user_id=user.id,
            status=MembershipStatus.ACTIVE,
        )
        db.add(mem)
        await db.flush()
    tpl = (await db.execute(select(RoleTemplate).where(RoleTemplate.code == template_code))).scalar_one()
    ra = RoleAssignment(
        institution_id=institution_id,
        membership_id=mem.id,
        role_template_id=tpl.id,
        status=AssignmentStatus.ACTIVE,
    )
    db.add(ra)
    await db.flush()
    db.add(
        RoleAssignmentScope(
            role_assignment_id=ra.id,
            institution_id=institution_id,
            scope_type=RoleScopeType.INSTITUTION,
        )
    )
    await db.flush()
    return mem


@pytest.mark.asyncio
async def test_cross_tenant_idor_rejected_for_session_delegation_and_request(
    async_client: AsyncClient,
    db_session: AsyncSession,
):
    """Cross-tenant access to ATTENDANCE_SESSION, DELEGATION, and STUDENT_ATTENDANCE_REQUEST returns 403."""
    inst_a_id = uuid.UUID(DEFAULT_INSTITUTION_ID)
    inst_b = Institution(
        id=uuid.uuid4(),
        code="INST_B_TEST",
        name="Tenant B University",
        status=InstitutionStatus.ACTIVE,
    )
    db_session.add(inst_b)
    await db_session.flush()

    actor_a = User(
        institutional_id="admin_tenant_a",
        email="admin_a@inst-a.edu",
        password_hash=get_password_hash("password"),
        full_name="Admin Tenant A",
        role=UserRole.ADMIN,
        account_status=AccountStatus.ACTIVE,
    )
    faculty_b = User(
        institutional_id="fac_tenant_b",
        email="fac_b@inst-b.edu",
        password_hash=get_password_hash("password"),
        full_name="Faculty Tenant B",
        role=UserRole.FACULTY,
        account_status=AccountStatus.ACTIVE,
    )
    student_b = User(
        institutional_id="stu_tenant_b",
        email="stu_b@inst-b.edu",
        password_hash=get_password_hash("password"),
        full_name="Student Tenant B",
        role=UserRole.STUDENT,
        account_status=AccountStatus.ACTIVE,
    )
    db_session.add_all([actor_a, faculty_b, student_b])
    await db_session.flush()

    await _grant_role(db_session, actor_a, inst_a_id, "CENTRAL_INSTITUTION_ADMIN")
    mem_b_fac = await _grant_role(db_session, faculty_b, inst_b.id, "FACULTY")

    # Create Tenant B academic hierarchy + session + delegation + student request
    campus_b = Campus(institution_id=inst_b.id, code="MAIN-B", name="Main B", status=CampusStatus.ACTIVE)
    dept_b = Department(institution_id=inst_b.id, code="CSE-B", name="CSE B")
    term_b = AcademicTerm(
        institution_id=inst_b.id,
        code="2026-B",
        name="2026 B",
        academic_year="2026-2027",
        start_date=date(2026, 1, 1),
        end_date=date(2026, 12, 31),
    )
    db_session.add_all([campus_b, dept_b, term_b])
    await db_session.flush()

    subj_b = Subject(institution_id=inst_b.id, department_id=dept_b.id, code="CSB101", name="CS B")
    sec_b = ClassSection(
        institution_id=inst_b.id,
        campus_id=campus_b.id,
        department_id=dept_b.id,
        academic_term_id=term_b.id,
        section_code="B-SEC-1",
        cohort_year=2026,
    )
    db_session.add_all([subj_b, sec_b])
    await db_session.flush()

    ta_b = TeachingAssignment(
        institution_id=inst_b.id,
        class_section_id=sec_b.id,
        subject_id=subj_b.id,
        academic_term_id=term_b.id,
        faculty_user_id=faculty_b.id,
        created_by_user_id=faculty_b.id,
    )
    db_session.add(ta_b)
    await db_session.flush()

    sess_b = AttendanceSession(
        institution_id=inst_b.id,
        client_session_uuid=uuid.uuid4(),
        teaching_assignment_id=ta_b.id,
        session_date=date.today(),
        period_slot_or_sequence=1,
        regular_faculty_user_id=faculty_b.id,
        conducting_faculty_user_id=faculty_b.id,
    )
    req_b = StudentAttendanceRequest(
        institution_id=inst_b.id,
        student_user_id=student_b.id,
        teaching_assignment_id=ta_b.id,
        session_date=date.today(),
        student_note="Please mark me present",
    )
    ra_b = (
        await db_session.execute(select(RoleAssignment).where(RoleAssignment.membership_id == mem_b_fac.id))
    ).scalar_one()
    now = datetime.now(timezone.utc)
    delg_b = Delegation(
        institution_id=inst_b.id,
        grantor_role_assignment_id=ra_b.id,
        grantee_membership_id=mem_b_fac.id,
        delegation_type=DelegationType.FACULTY_SUBSTITUTE,
        status=DelegationLifecycleStatus.ACTIVE,
        valid_from=now - timedelta(days=1),
        valid_until=now + timedelta(days=1),
        reason="Tenant B sub",
    )
    db_session.add_all([sess_b, req_b, delg_b])
    await db_session.flush()

    token_a = create_access_token(
        subject=str(actor_a.id),
        role=actor_a.role.value,
        institutional_id=actor_a.institutional_id,
    )
    headers_a = {"Authorization": f"Bearer {token_a}", "X-Institution-ID": str(inst_a_id)}

    r1 = await async_client.get(f"/test-phase3/sessions/{sess_b.id}", headers=headers_a)
    assert r1.status_code == 403

    r2 = await async_client.get(f"/test-phase3/delegations/{delg_b.id}", headers=headers_a)
    assert r2.status_code == 403

    r3 = await async_client.get(f"/test-phase3/requests/{req_b.id}", headers=headers_a)
    assert r3.status_code == 403

    # Verify unsupported resource type fails closed
    evaluator = AuthorizationEvaluator(db_session)
    unsupported = await evaluator.evaluate(
        actor_user_id=actor_a.id,
        permission_code="institution.manage",
        institution_id=inst_a_id,
        resource_type="UNKNOWN_RESOURCE",
        resource_id=uuid.uuid4(),
    )
    assert unsupported.allowed is False
    assert unsupported.reason_code == "CROSS_INSTITUTION_RESOURCE"


@pytest.mark.asyncio
async def test_revoked_membership_never_auto_recreated_and_denied_audit_persisted(
    async_client: AsyncClient,
    db_session: AsyncSession,
):
    """Revoked/suspended membership returns 403 without auto-provisioning, and DENIED audit is persisted."""
    inst_id = uuid.UUID(DEFAULT_INSTITUTION_ID)
    revoked_user = User(
        institutional_id="revoked_mem_user",
        email="revoked_mem@inst.edu",
        password_hash=get_password_hash("password"),
        full_name="Revoked Member",
        role=UserRole.FACULTY,
        account_status=AccountStatus.ACTIVE,
    )
    db_session.add(revoked_user)
    await db_session.flush()

    # Revoke any trigger-created membership
    mem = (
        await db_session.execute(
            select(InstitutionMembership).where(InstitutionMembership.user_id == revoked_user.id)
        )
    ).scalar_one_or_none()
    if mem:
        mem.status = MembershipStatus.REVOKED
    else:
        mem = InstitutionMembership(
            institution_id=inst_id,
            user_id=revoked_user.id,
            status=MembershipStatus.REVOKED,
        )
        db_session.add(mem)
    await db_session.flush()

    token = create_access_token(
        subject=str(revoked_user.id),
        role=revoked_user.role.value,
        institutional_id=revoked_user.institutional_id,
    )
    headers = {"Authorization": f"Bearer {token}"}

    me_resp = await async_client.get("/api/v1/auth/me", headers=headers)
    assert me_resp.status_code == 403

    active_mems = (
        await db_session.execute(
            select(InstitutionMembership).where(
                InstitutionMembership.user_id == revoked_user.id,
                InstitutionMembership.status == MembershipStatus.ACTIVE,
            )
        )
    ).scalars().all()
    assert active_mems == []

    # Now test DENIED audit persistence on 403 from require_permission
    unprivileged_user = User(
        institutional_id="unpriv_audit_user",
        email="unpriv_audit@inst.edu",
        password_hash=get_password_hash("password"),
        full_name="Unprivileged User",
        role=UserRole.STUDENT,
        account_status=AccountStatus.ACTIVE,
    )
    db_session.add(unprivileged_user)
    await db_session.flush()
    await _grant_role(db_session, unprivileged_user, inst_id, "STUDENT")

    unpriv_token = create_access_token(
        subject=str(unprivileged_user.id),
        role=unprivileged_user.role.value,
        institutional_id=unprivileged_user.institutional_id,
    )
    denied_resp = await async_client.get(
        f"/test-phase3/delegations/{uuid.uuid4()}",
        headers={"Authorization": f"Bearer {unpriv_token}"},
    )
    assert denied_resp.status_code == 403

    audits = (
        await db_session.execute(
            select(AuthorizationAudit).where(
                AuthorizationAudit.actor_user_id == unprivileged_user.id,
                AuthorizationAudit.outcome == AuditOutcome.DENIED,
            )
        )
    ).scalars().all()
    assert len(audits) >= 1


@pytest.mark.asyncio
async def test_logout_revokes_jwt_immediately_and_admin_alias_removed(
    async_client: AsyncClient,
    db_session: AsyncSession,
):
    """Logged-out JWTs are immediately rejected on /me, refresh rotates tokens, and 'admin' does not alias 'admin_meera'."""
    inst_id = uuid.UUID(DEFAULT_INSTITUTION_ID)
    admin_meera = User(
        institutional_id="admin_meera",
        email="admin_meera@inst.edu",
        password_hash=get_password_hash("AdminPass123!"),
        full_name="Admin Meera",
        role=UserRole.ADMIN,
        account_status=AccountStatus.ACTIVE,
    )
    db_session.add(admin_meera)
    await db_session.flush()
    await _grant_role(db_session, admin_meera, inst_id, "CENTRAL_INSTITUTION_ADMIN")

    # 1. 'admin' must NOT alias to 'admin_meera'
    alias_resp = await async_client.post(
        "/api/v1/auth/login",
        json={"username": "admin", "password": "AdminPass123!"},
    )
    assert alias_resp.status_code == 401

    # 2. Login as admin_meera
    login_resp = await async_client.post(
        "/api/v1/auth/login",
        json={"username": "admin_meera", "password": "AdminPass123!"},
    )
    assert login_resp.status_code == 200
    tokens = login_resp.json()
    access_token = tokens["access_token"]
    refresh_token = tokens["refresh_token"]
    assert refresh_token

    # 3. Verify /me works before logout
    me_ok = await async_client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {access_token}"},
    )
    assert me_ok.status_code == 200

    # 4. Refresh token rotation
    refresh_resp = await async_client.post(
        "/api/v1/auth/refresh",
        json={"refresh_token": refresh_token},
    )
    assert refresh_resp.status_code == 200
    rotated = refresh_resp.json()
    new_access = rotated["access_token"]
    new_refresh = rotated["refresh_token"]
    assert new_refresh != refresh_token

    # 5. Logout with new_access + new_refresh
    logout_resp = await async_client.post(
        "/api/v1/auth/logout",
        json={"refresh_token": new_refresh},
        headers={"Authorization": f"Bearer {new_access}"},
    )
    assert logout_resp.status_code == 200

    # 6. Logged-out JWT must be immediately rejected on /me
    me_after = await async_client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {new_access}"},
    )
    assert me_after.status_code == 401

    # 7. Revoked refresh token must be rejected on /refresh
    refresh_after = await async_client.post(
        "/api/v1/auth/refresh",
        json={"refresh_token": new_refresh},
    )
    assert refresh_after.status_code == 401


@pytest.mark.asyncio
async def test_logout_revokes_refresh_token_when_access_token_expired(
    async_client: AsyncClient,
    db_session: AsyncSession,
):
    """Logout must still revoke the refresh token when the caller's access token has expired."""
    from datetime import timedelta
    from src.core.security import create_access_token

    inst_id = uuid.UUID(DEFAULT_INSTITUTION_ID)
    fac_user = User(
        institutional_id="fac_expired_logout",
        email="fac_expired_logout@inst.edu",
        password_hash=get_password_hash("FacPass123!"),
        full_name="Expired Token Faculty",
        role=UserRole.FACULTY,
        account_status=AccountStatus.ACTIVE,
    )
    db_session.add(fac_user)
    await db_session.flush()
    await _grant_role(db_session, fac_user, inst_id, "FACULTY")

    login_resp = await async_client.post(
        "/api/v1/auth/login",
        json={"username": "fac_expired_logout", "password": "FacPass123!"},
    )
    assert login_resp.status_code == 200
    refresh_token = login_resp.json()["refresh_token"]

    expired_jwt = create_access_token(
        subject=str(fac_user.id),
        role=fac_user.role.value,
        institutional_id=fac_user.institutional_id,
        expires_delta=timedelta(seconds=-30),
        token_version=fac_user.token_version,
    )

    logout_resp = await async_client.post(
        "/api/v1/auth/logout",
        json={"refresh_token": refresh_token},
        headers={"Authorization": f"Bearer {expired_jwt}"},
    )
    assert logout_resp.status_code == 200

    refresh_after = await async_client.post(
        "/api/v1/auth/refresh",
        json={"refresh_token": refresh_token},
    )
    assert refresh_after.status_code == 401

    # Unauthenticated logout with no valid/expired JWT and no refresh token must still be rejected
    anon_resp = await async_client.post("/api/v1/auth/logout", json={})
    assert anon_resp.status_code == 401
