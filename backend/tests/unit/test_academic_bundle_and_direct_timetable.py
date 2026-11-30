from datetime import date, time
import uuid
import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from src.core.security import create_access_token
from src.models.academic import (
    DEFAULT_INSTITUTION_ID,
    AcademicPeriod,
    AcademicTerm,
    ClassSection,
    Department,
    Program,
    Subject,
    TermStatus,
)
from src.models.access_control import Campus
from src.models.user import AccountStatus, User, UserRole
from tests.unit.test_academic_workflows import ensure_default_institution


def make_user(email: str, full_name: str, role: UserRole, institutional_id: str) -> User:
    return User(
        institutional_id=institutional_id,
        email=email,
        password_hash="test_hashed_password",
        full_name=full_name,
        role=role,
        account_status=AccountStatus.ACTIVE,
    )


@pytest.mark.asyncio
async def test_academic_bundle_and_direct_timetable(async_client: AsyncClient, db_session: AsyncSession):
    await ensure_default_institution(db_session)

    # 1. Setup Admin & Faculty
    admin = make_user("bundle_admin@test.edu", "Bundle Admin", UserRole.ADMIN, "ADM-BUNDLE-01")
    faculty = make_user("bundle_faculty@test.edu", "Bundle Faculty", UserRole.FACULTY, "FAC-BUNDLE-01")
    db_session.add_all([admin, faculty])
    await db_session.flush()

    admin_token = create_access_token(
        subject=str(admin.id),
        role=admin.role.value,
        institutional_id=admin.institutional_id,
    )
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    # 2. Setup Reference Entities
    dept = Department(
        institution_id=DEFAULT_INSTITUTION_ID,
        code="CS_BUNDLE",
        name="Computer Science Bundle",
    )
    campus = Campus(
        institution_id=DEFAULT_INSTITUTION_ID,
        code="MAIN_BUNDLE",
        name="Main Campus Bundle",
    )
    db_session.add_all([dept, campus])
    await db_session.flush()

    term = AcademicTerm(
        institution_id=DEFAULT_INSTITUTION_ID,
        name="Fall 2026 Bundle",
        start_date=date(2026, 8, 1),
        end_date=date(2026, 12, 20),
        status=TermStatus.ACTIVE,
    )
    subj = Subject(
        institution_id=DEFAULT_INSTITUTION_ID,
        department_id=dept.id,
        code="CS101B",
        name="Bundle Intro to CS",
        credits=3,
    )
    sec = ClassSection(
        institution_id=DEFAULT_INSTITUTION_ID,
        department_id=dept.id,
        academic_term_id=term.id,
        section_code="CS-1A-BUNDLE",
        cohort_year=2026,
    )
    period = AcademicPeriod(
        institution_id=DEFAULT_INSTITUTION_ID,
        period_number=51,
        name="Period 51 Bundle",
        start_time=time(9, 0),
        end_time=time(10, 0),
        is_break=False,
        is_active=True,
    )
    db_session.add_all([term, subj, sec, period])
    await db_session.flush()

    # 3. Test GET /api/v1/admin/academics/bundle
    bundle_res = await async_client.get("/api/v1/admin/academics/bundle", headers=admin_headers)
    assert bundle_res.status_code == 200, f"Bundle failed: {bundle_res.text}"
    bundle_data = bundle_res.json()

    assert "campuses" in bundle_data
    assert "departments" in bundle_data
    assert "raw_departments" in bundle_data
    assert "programs" in bundle_data
    assert "terms" in bundle_data
    assert "subjects" in bundle_data
    assert "sections" in bundle_data
    assert "faculty" in bundle_data
    assert "periods" in bundle_data
    assert "assignments" in bundle_data
    assert "timetable" in bundle_data

    # Verify entities present
    assert any(c["code"] == "MAIN_BUNDLE" for c in bundle_data["campuses"])
    assert any(d["code"] == "CS_BUNDLE" for d in bundle_data["departments"])
    assert any(s["code"] == "CS101B" for s in bundle_data["subjects"])
    assert any(sc["section_code"] == "CS-1A-BUNDLE" for sc in bundle_data["sections"])
    assert any(p["name"] == "Period 1 Bundle" for p in bundle_data["periods"])

    # 4. Test POST /api/v1/admin/timetable with direct parameters (no prior teaching_assignment_id)
    tt_payload = {
        "class_section_id": str(sec.id),
        "subject_id": str(subj.id),
        "faculty_user_id": str(faculty.id),
        "academic_period_id": str(period.id),
        "academic_term_id": str(term.id),
        "day_of_week": 1,
        "room_number": "ROOM-BUNDLE-101",
    }
    tt_res = await async_client.post("/api/v1/admin/timetable", json=tt_payload, headers=admin_headers)
    assert tt_res.status_code == 201, f"Direct timetable creation failed: {tt_res.text}"
    tt_data = tt_res.json()
    assert tt_data["room_number"] == "ROOM-BUNDLE-101"
    assert tt_data["subject_code"] == "CS101B"
    assert tt_data["section_code"] == "CS-1A-BUNDLE"
    assert tt_data["teaching_assignment_id"] is not None
