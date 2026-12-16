"""Explicit CLI backfill script for active RoleAssignments missing RoleAssignmentScope rows.

Run manually by an administrator during maintenance or deployment:
    python -m scripts.backfill_role_scopes
"""
import asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import async_session_factory
from src.models.access_control import (
    AssignmentStatus,
    RoleAssignment,
    RoleAssignmentScope,
    RoleScopeType,
)


async def backfill_missing_role_scopes(db: AsyncSession) -> int:
    """Attach INSTITUTION scope to any active RoleAssignment that lacks scope rows."""
    stmt = (
        select(RoleAssignment)
        .outerjoin(
            RoleAssignmentScope,
            RoleAssignmentScope.role_assignment_id == RoleAssignment.id,
        )
        .where(
            RoleAssignment.status == AssignmentStatus.ACTIVE,
            RoleAssignmentScope.id.is_(None),
        )
    )
    unscoped_assignments = (await db.execute(stmt)).scalars().all()
    created_count = 0

    for ra in unscoped_assignments:
        db.add(
            RoleAssignmentScope(
                role_assignment_id=ra.id,
                institution_id=ra.institution_id,
                scope_type=RoleScopeType.INSTITUTION,
            )
        )
        created_count += 1

    if created_count:
        await db.flush()

    return created_count


async def main() -> None:
    async with async_session_factory() as session:
        count = await backfill_missing_role_scopes(session)
        await session.commit()
        print(f"Backfilled {count} missing role assignment scope(s).")


if __name__ == "__main__":
    asyncio.run(main())
