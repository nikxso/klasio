"""Regression tests for production errors observed in Azure logs and full-app audit."""

from datetime import date, datetime, timezone
import uuid
import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.core.security import create_access_token, get_password_hash
from src.models.academic import AcademicTerm, ClassSection, Department, Program, Subject
from src.models.access_control import (
    AssignmentStatus,
    DEFAULT_INSTITUTION_ID,
    InstitutionMembership,
    MembershipStatus,
    RoleAssignment,
    RoleAssignmentScope,
    RoleScopeType,
    RoleTemplate,
)
from src.models.assignment import TeachingAssignment
from src.models.attendance import (
    AttendanceSession,
    AttendanceSessionStatus,
    SessionApplicability,
)
from src.models.user import AccountStatus, User, UserRole
from tests.test_admin_crud import setup_admin_headers


@pytest.mark.asyncio
async def test_faculty_held_sessions_endpoint_no_attribute_error(
    async_client: AsyncClient, db_session: AsyncSession
):
    """Regression: GET /api/v1/faculty/assignments/{id}/sessions crashed with AttributeError."""
    _, inst_uuid = await setup_admin_headers(async_client, db_session)

    faculty = User(
        institutional_id=f"FAC-REG-{uuid.uuid4().hex[:6]}",
        email=f"fac_reg_{uuid.uuid4().hex[:6]}@klasio.edu",
        password_hash=get_password_hash("Password123!"),
        full_name="Prof. Regression",
        role=UserRole.FACULTY,
        account_status=AccountStatus.ACTIVE,
    )
    dept = Department(institution_id=inst_uuid, code=f"DR{uuid.uuid4().hex[:4].upper()}", name="CS")
    term = AcademicTerm(
        institution_id=inst_uuid,
        code=f"TR{uuid.uuid4().hex[:4].upper()}",
        name="Fall 2026",
        academic_year="2026-2027",
        start_date=date(2026, 8, 1),
        end_date=date(2026, 12, 20),
    )
    db_session.add_all([faculty, dept, term])
    await db_session.flush()

    subj = Subject(
        institution_id=inst_uuid,
        department_id=dept.id,
        code=f"CS{uuid.uuid4().hex[:4].upper()}",
        name="Algorithms",
        credits=4,
    )
    sec = ClassSection(
        institution_id=inst_uuid,
        department_id=dept.id,
        academic_term_id=term.id,
        section_code=f"SEC-{uuid.uuid4().hex[:4].upper()}",
        cohort_year=2026,
    )
    db_session.add_all([subj, sec])
    await db_session.flush()

    ta = TeachingAssignment(
        institution_id=inst_uuid,
        faculty_user_id=faculty.id,
        class_section_id=sec.id,
        subject_id=subj.id,
        academic_term_id=term.id,
        teaching_group="DEFAULT",
        is_active=True,
        created_by_user_id=faculty.id,
    )
    db_session.add(ta)
    await db_session.flush()

    sess = AttendanceSession(
        institution_id=inst_uuid,
        client_session_uuid=uuid.uuid4(),
        teaching_assignment_id=ta.id,
        session_date=date.today(),
        period_slot_or_sequence=1,
        applicability_status=SessionApplicability.COUNTED,
        regular_faculty_user_id=faculty.id,
        conducting_faculty_user_id=faculty.id,
        session_status=AttendanceSessionStatus.FINALIZED,
        finalized_at=datetime.now(timezone.utc),
        records_count=10,
        present_count=9,
        absent_count=1,
        excused_count=0,
    )
    db_session.add(sess)
    await db_session.flush()

    fac_token = create_access_token(
        subject=str(faculty.id),
        role=UserRole.FACULTY.value,
        institutional_id=faculty.institutional_id,
    )
    res = await async_client.get(
        f"/api/v1/faculty/assignments/{ta.id}/sessions",
        headers={"Authorization": f"Bearer {fac_token}"},
    )
    assert res.status_code == 200
    body = res.json()
    assert len(body) == 1
    assert body[0]["conducting_faculty_name"] == "Prof. Regression"


@pytest.mark.asyncio
async def test_duplicate_teaching_assignment_returns_conflict_not_500(
    async_client: AsyncClient, db_session: AsyncSession
):
    """Regression: POST /api/v1/admin/assignments crashed with UniqueViolationError."""
    admin, inst_uuid = await setup_admin_headers(async_client, db_session)

    faculty = User(
        institutional_id=f"FAC-DUP-{uuid.uuid4().hex[:6]}",
        email=f"fac_dup_{uuid.uuid4().hex[:6]}@klasio.edu",
        password_hash=get_password_hash("Password123!"),
        full_name="Prof. Dup",
        role=UserRole.FACULTY,
        account_status=AccountStatus.ACTIVE,
    )
    dept = Department(institution_id=inst_uuid, code=f"DD{uuid.uuid4().hex[:4].upper()}", name="ECE")
    term = AcademicTerm(
        institution_id=inst_uuid,
        code=f"TD{uuid.uuid4().hex[:4].upper()}",
        name="Spring 2026",
        academic_year="2025-2026",
        start_date=date(2026, 1, 1),
        end_date=date(2026, 6, 30),
    )
    db_session.add_all([faculty, dept, term])
    await db_session.flush()

    mem = (
        await db_session.execute(
            select(InstitutionMembership).where(
                InstitutionMembership.user_id == faculty.id,
                InstitutionMembership.institution_id == inst_uuid,
            )
        )
    ).scalar_one_or_none()
    if not mem:
        db_session.add(InstitutionMembership(institution_id=inst_uuid, user_id=faculty.id, status=MembershipStatus.ACTIVE))
        await db_session.flush()

    subj = Subject(
        institution_id=inst_uuid,
        department_id=dept.id,
        code=f"EC{uuid.uuid4().hex[:4].upper()}",
        name="Signals",
        credits=3,
    )
    sec = ClassSection(
        institution_id=inst_uuid,
        department_id=dept.id,
        academic_term_id=term.id,
        section_code=f"SECD-{uuid.uuid4().hex[:4].upper()}",
        cohort_year=2026,
    )
    db_session.add_all([subj, sec])
    await db_session.flush()

    payload = {
        "faculty_user_id": str(faculty.id),
        "class_section_id": str(sec.id),
        "subject_id": str(subj.id),
        "academic_term_id": str(term.id),
        "is_active": True,
    }
    res1 = await async_client.post("/api/v1/admin/assignments", json=payload)
    assert res1.status_code == 201

    res2 = await async_client.post("/api/v1/admin/assignments", json=payload)
    assert res2.status_code == 400
    assert res2.json()["error"] == "CONFLICT_ERROR"


@pytest.mark.asyncio
async def test_role_assignment_scope_validation_and_user_role_scoping(
    async_client: AsyncClient, db_session: AsyncSession
):
    """Regression: scoped role assignment without target ID returns 422, and user role creation attaches INSTITUTION scope."""
    _, inst_uuid = await setup_admin_headers(async_client, db_session)

    # Create user via admin endpoint and verify initial RoleAssignment has a scope row
    fac_res = await async_client.post(
        "/api/v1/admin/users",
        json={
            "full_name": "Scoped Faculty",
            "email": f"scoped_fac_{uuid.uuid4().hex[:6]}@klasio.edu",
            "institutional_id": f"FAC-SC-{uuid.uuid4().hex[:6]}",
            "password": "Password123!",
            "role": "FACULTY",
        },
    )
    assert fac_res.status_code == 201
    fac_data = fac_res.json()
    fac_id = uuid.UUID(fac_data["id"])
    fac_mem_id = uuid.UUID(fac_data["membership_id"])

    scopes = (
        await db_session.execute(
            select(RoleAssignmentScope)
            .join(RoleAssignment, RoleAssignmentScope.role_assignment_id == RoleAssignment.id)
            .where(RoleAssignment.membership_id == fac_mem_id)
        )
    ).scalars().all()
    assert len(scopes) >= 1
    assert scopes[0].scope_type == RoleScopeType.INSTITUTION

    # Grant CAMPUS_ADMIN via /users/{id}/roles and verify /auth/me surfaces its permissions
    grant_res = await async_client.post(
        f"/api/v1/admin/users/{fac_id}/roles",
        json={"role_code": "CAMPUS_ADMIN", "reason": "Test grant"},
    )
    assert grant_res.status_code == 200

    fac_token = create_access_token(
        subject=str(fac_id),
        role="FACULTY",
        institutional_id=fac_data["identifier"],
    )
    me_res = await async_client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {fac_token}"},
    )
    assert me_res.status_code == 200
    assert "campus.view" in me_res.json()["permissions"]
    assert "academic_structure.create" in me_res.json()["permissions"]

    # Attempting CLASS_SECTION role assignment without class_section_id must return 422, not 500
    tpl = (await db_session.execute(select(RoleTemplate).where(RoleTemplate.code == "CLASS_ADVISOR"))).scalar_one()
    bad_assign = await async_client.post(
        "/api/v1/admin/access-control/role-assignments",
        json={
            "membership_id": str(fac_mem_id),
            "role_template_id": str(tpl.id),
            "scope_type": "CLASS_SECTION",
            "reason": "Missing target ID",
        },
    )
    assert bad_assign.status_code == 422


@pytest.mark.asyncio
async def test_faculty_periods_and_colleagues_accessible(
    async_client: AsyncClient, db_session: AsyncSession
):
    """Regression: faculty screens no longer hit /admin/periods or /admin/users (403)."""
    _, inst_uuid = await setup_admin_headers(async_client, db_session)
    fac_res = await async_client.post(
        "/api/v1/admin/users",
        json={
            "full_name": "Period Faculty",
            "email": f"per_fac_{uuid.uuid4().hex[:6]}@klasio.edu",
            "institutional_id": f"FAC-PF-{uuid.uuid4().hex[:6]}",
            "password": "Password123!",
            "role": "FACULTY",
        },
    )
    assert fac_res.status_code == 201
    fac = fac_res.json()
    fac_token = create_access_token(
        subject=fac["id"],
        role="FACULTY",
        institutional_id=fac["identifier"],
    )

    p_res = await async_client.get(
        "/api/v1/faculty/periods",
        headers={"Authorization": f"Bearer {fac_token}"},
    )
    assert p_res.status_code == 200
    assert isinstance(p_res.json(), list)

    c_res = await async_client.get(
        "/api/v1/faculty/colleagues",
        headers={"Authorization": f"Bearer {fac_token}"},
    )
    assert c_res.status_code == 200
    assert isinstance(c_res.json(), list)


@pytest.mark.asyncio
async def test_backfill_missing_role_scopes_idempotent(
    async_client: AsyncClient, db_session: AsyncSession
):
    """Regression: backfill_missing_role_scopes adds INSTITUTION scope only once to unscoped active assignments."""
    from scripts.backfill_role_scopes import backfill_missing_role_scopes
    from src.models.access_control import AssignmentStatus, InstitutionMembership
    from src.models.user import User, UserRole

    _, inst_uuid = await setup_admin_headers(async_client, db_session)
    tpl = (await db_session.execute(select(RoleTemplate).where(RoleTemplate.code == "STUDENT"))).scalar_one()

    user = User(
        institutional_id=f"STU-BF-{uuid.uuid4().hex[:6]}",
        email=f"bf_{uuid.uuid4().hex[:6]}@klasio.edu",
        full_name="Backfill Student",
        password_hash="x",
        role=UserRole.STUDENT,
    )
    db_session.add(user)
    await db_session.flush()

    mem = (
        await db_session.execute(
            select(InstitutionMembership).where(
                InstitutionMembership.institution_id == inst_uuid,
                InstitutionMembership.user_id == user.id,
            )
        )
    ).scalar_one_or_none()
    if mem is None:
        mem = InstitutionMembership(institution_id=inst_uuid, user_id=user.id)
        db_session.add(mem)
        await db_session.flush()

    unscoped_ra = RoleAssignment(
        institution_id=inst_uuid,
        membership_id=mem.id,
        role_template_id=tpl.id,
        status=AssignmentStatus.ACTIVE,
        reason="Legacy unscoped seed",
    )
    db_session.add(unscoped_ra)
    await db_session.flush()

    first_count = await backfill_missing_role_scopes(db_session)
    assert first_count >= 1

    scopes = (
        await db_session.execute(
            select(RoleAssignmentScope).where(RoleAssignmentScope.role_assignment_id == unscoped_ra.id)
        )
    ).scalars().all()
    assert len(scopes) == 1
    assert scopes[0].scope_type == RoleScopeType.INSTITUTION

    second_count = await backfill_missing_role_scopes(db_session)
    assert second_count == 0


@pytest.mark.asyncio
async def test_revoke_user_role_multi_role_no_500_and_faculty_directory_access(
    async_client: AsyncClient, db_session: AsyncSession
):
    """Regression: revoking a role on multi-role user does not 500, and DEPARTMENT_HEAD faculty can read directory."""
    _, inst_uuid = await setup_admin_headers(async_client, db_session)

    fac_res = await async_client.post(
        "/api/v1/admin/users",
        json={
            "full_name": "Multi Role Faculty",
            "email": f"multi_fac_{uuid.uuid4().hex[:6]}@klasio.edu",
            "institutional_id": f"FAC-MR-{uuid.uuid4().hex[:6]}",
            "password": "Password123!",
            "role": "FACULTY",
        },
    )
    assert fac_res.status_code == 201
    fac = fac_res.json()
    fac_id = fac["id"]

    # Add two roles: CLASS_ADVISOR and DEPARTMENT_HEAD
    for code in ("CLASS_ADVISOR", "DEPARTMENT_HEAD"):
        grant = await async_client.post(
            f"/api/v1/admin/users/{fac_id}/roles",
            json={"role_code": code, "reason": "Multi-role test"},
        )
        assert grant.status_code == 200

    # Revoke CLASS_ADVISOR cleanly (previously crashed with NotImplementedError 500)
    rev = await async_client.delete(f"/api/v1/admin/users/{fac_id}/roles/CLASS_ADVISOR")
    assert rev.status_code == 200
    assert "CLASS_ADVISOR" not in rev.json()["roles"]
    assert "FACULTY" in rev.json()["roles"]

    # Faculty holding DEPARTMENT_HEAD can list users & faculty assignments
    fac_token = create_access_token(
        subject=fac_id,
        role="FACULTY",
        institutional_id=fac["identifier"],
    )
    users_res = await async_client.get(
        "/api/v1/admin/users?role=student",
        headers={"Authorization": f"Bearer {fac_token}"},
    )
    assert users_res.status_code == 200

    assign_res = await async_client.get(
        f"/api/v1/admin/faculty/{fac_id}/assignments",
        headers={"Authorization": f"Bearer {fac_token}"},
    )
    assert assign_res.status_code == 200
