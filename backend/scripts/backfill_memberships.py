"""Explicit CLI backfill script for legacy users without an InstitutionMembership or RoleAssignment.

Run manually by an administrator during migration; never invoked at request time.
"""
import asyncio
import uuid
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import async_session_factory
from src.models.access_control import (
    DEFAULT_INSTITUTION_ID,
    AssignmentStatus,
    Institution,
    InstitutionMembership,
    InstitutionStatus,
    MembershipStatus,
    RoleAssignment,
    RoleAssignmentScope,
    RoleScopeType,
    RoleTemplate,
)
from src.models.user import User, UserRole


async def backfill_legacy_memberships(db: AsyncSession) -> int:
    """Create default InstitutionMembership and RoleAssignment for legacy users missing them."""
    inst = (await db.execute(select(Institution).limit(1))).scalar_one_or_none()
    if not inst:
        inst = Institution(
            id=uuid.UUID(DEFAULT_INSTITUTION_ID),
            code="KLASIO_MAIN",
            name="Klasio Institute of Technology",
            status=InstitutionStatus.ACTIVE,
        )
        db.add(inst)
        await db.flush()

    users = (await db.execute(select(User))).scalars().all()
    created_count = 0

    for user in users:
        mem = (
            await db.execute(
                select(InstitutionMembership).where(InstitutionMembership.user_id == user.id).limit(1)
            )
        ).scalar_one_or_none()
        if not mem:
            mem = InstitutionMembership(
                institution_id=inst.id,
                user_id=user.id,
                status=MembershipStatus.ACTIVE,
            )
            db.add(mem)
            await db.flush()
            created_count += 1

        existing_ra = (
            await db.execute(
                select(RoleAssignment.id).where(RoleAssignment.membership_id == mem.id).limit(1)
            )
        ).scalar_one_or_none()
        if existing_ra:
            continue

        target_code = "STUDENT"
        if user.role == UserRole.ADMIN:
            target_code = "CENTRAL_INSTITUTION_ADMIN"
        elif user.role == UserRole.FACULTY:
            target_code = "FACULTY"

        tpl = (await db.execute(select(RoleTemplate).where(RoleTemplate.code == target_code))).scalar_one_or_none()
        if not tpl:
            continue

        ra = RoleAssignment(
            institution_id=mem.institution_id,
            membership_id=mem.id,
            role_template_id=tpl.id,
            status=AssignmentStatus.ACTIVE,
            reason="Explicit CLI migration backfill from legacy account category",
        )
        db.add(ra)
        await db.flush()
        db.add(
            RoleAssignmentScope(
                role_assignment_id=ra.id,
                institution_id=mem.institution_id,
                scope_type=RoleScopeType.INSTITUTION,
            )
        )
        await db.flush()

    return created_count


async def main() -> None:
    async with async_session_factory() as session:
        count = await backfill_legacy_memberships(session)
        await session.commit()
        print(f"Backfilled {count} missing institution memberships.")


if __name__ == "__main__":
    asyncio.run(main())
