from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
import time
from typing import Deque, Dict, List, Optional, Set, Tuple
import uuid
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import selectinload
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import get_settings
from src.core.exceptions import AuthenticationError
from src.core.permissions import (
    bearer_scheme,
    get_current_user,
    resolve_tenant_and_membership,
)
from src.core.security import (
    create_access_token,
    decode_access_token,
    generate_refresh_token,
    hash_refresh_token,
    verify_dummy_password,
    verify_password,
)
from src.database import get_db_session
from src.models.access_control import (
    AssignmentStatus,
    RoleAssignment,
    RoleAssignmentScope,
    RoleTemplate,
)
from src.models.user import AccountStatus, RefreshToken, RevokedToken, User, UserRole
from src.schemas.auth import (
    LoginRequest,
    LogoutRequest,
    RefreshTokenRequest,
    RoleAssignmentSummary,
    TokenResponse,
    UserContextResponse,
)

settings = get_settings()

router = APIRouter(prefix="/api/v1/auth", tags=["Authentication & Context"])

# In-memory sliding-window brute-force protection keyed by (client_ip, username)
_FAILED_LOGIN_ATTEMPTS: Dict[Tuple[str, str], Deque[float]] = defaultdict(deque)
_LOCKED_OUT_UNTIL: Dict[Tuple[str, str], float] = {}


def reset_login_rate_limiter() -> None:
    """Reset in-memory login rate-limit state (intended for test isolation)."""
    _FAILED_LOGIN_ATTEMPTS.clear()
    _LOCKED_OUT_UNTIL.clear()


def _client_key(request: Request, username: str) -> Tuple[str, str]:
    client_ip = request.client.host if request and request.client else "unknown"
    return (client_ip, username.strip().lower())


def _check_login_rate_limit(key: Tuple[str, str]) -> None:
    now = time.monotonic()
    lock_until = _LOCKED_OUT_UNTIL.get(key)
    if lock_until and now < lock_until:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed login attempts. Please try again later.",
        )
    if lock_until and now >= lock_until:
        _LOCKED_OUT_UNTIL.pop(key, None)


def _record_failed_login(key: Tuple[str, str]) -> None:
    now = time.monotonic()
    window = settings.LOGIN_RATE_LIMIT_WINDOW_SECONDS
    max_attempts = settings.LOGIN_RATE_LIMIT_MAX_ATTEMPTS
    q = _FAILED_LOGIN_ATTEMPTS[key]
    while q and now - q[0] > window:
        q.popleft()
    q.append(now)
    if len(q) >= max_attempts:
        _LOCKED_OUT_UNTIL[key] = now + settings.LOGIN_LOCKOUT_SECONDS
        q.clear()


def _clear_failed_login(key: Tuple[str, str]) -> None:
    _FAILED_LOGIN_ATTEMPTS.pop(key, None)
    _LOCKED_OUT_UNTIL.pop(key, None)

ADMIN_ROLE_CODES: Set[str] = {
    "INSTITUTION_OWNER",
    "CENTRAL_INSTITUTION_ADMIN",
    "CAMPUS_ADMIN",
    "ACCESS_ADMIN",
    "IT_ADMIN",
    "PRIVACY_BIOMETRIC_OFFICER",
    "PRIVACY_BIOMETRIC_GOVERNANCE",
    "INSTITUTIONAL_AUDITOR",
}

FACULTY_ROLE_CODES: Set[str] = {
    "ACADEMIC_REGISTRAR",
    "ADMISSIONS_OFFICER",
    "ENROLLMENT_OFFICER",
    "STUDENT_RECORDS_OFFICER",
    "DEPARTMENT_HEAD",
    "DEPARTMENT_HEAD_COORDINATOR",
    "PROGRAM_COORDINATOR",
    "TIMETABLE_COORDINATOR",
    "FACULTY",
    "TEACHING_ASSISTANT",
    "CLASS_ADVISOR",
    "BIOMETRIC_ENROLLMENT_OFFICER",
    "ATTENDANCE_AUDITOR",
}

STUDENT_ROLE_CODES: Set[str] = {
    "STUDENT",
}


def compute_legacy_role(user: User, role_assignments: List[RoleAssignment]) -> UserRole:
    """Compute backward-compatible UserRole (ADMIN, FACULTY, STUDENT) using tiered privilege hierarchy.

    Evaluates active, scoped role assignments first. An assignment without a scope grants
    no resource access and must not elevate the legacy role or JWT claim:
    1. ADMIN if any admin-tier template is assigned.
    2. FACULTY if any academic/teaching/auditor template is assigned.
    3. STUDENT if student template is assigned.
    4. Fall back to user.role only if no active role templates match.
    """
    assigned_codes = {
        ra.role_template.code
        for ra in role_assignments
        if ra.role_template and ra.role_template.is_active and ra.scopes
    }

    if assigned_codes & ADMIN_ROLE_CODES:
        return UserRole.ADMIN

    if assigned_codes & FACULTY_ROLE_CODES:
        return UserRole.FACULTY

    if assigned_codes & STUDENT_ROLE_CODES:
        return UserRole.STUDENT

    return user.role if user.role else UserRole.STUDENT


async def build_user_context(
    user: User,
    db: AsyncSession,
    request: Optional[Request] = None,
) -> UserContextResponse:
    """Assemble UserContextResponse with IAC v1 assignments, scoping, and permissions."""
    face_state = "UNREGISTERED"
    if user.face_profile and user.face_profile.registration_state:
        face_state = user.face_profile.registration_state.value

    # Resolve active tenant and membership context
    inst_id, membership = await resolve_tenant_and_membership(request, user, db)

    # Query active role assignments with temporal bounds matching AuthorizationEvaluator
    now = datetime.now(timezone.utc)
    assignment_stmt = (
        select(RoleAssignment)
        .options(
            selectinload(RoleAssignment.role_template).selectinload(RoleTemplate.permissions),
            selectinload(RoleAssignment.scopes).selectinload(RoleAssignmentScope.department),
        )
        .where(
            and_(
                RoleAssignment.membership_id == membership.id,
                RoleAssignment.status == AssignmentStatus.ACTIVE,
                RoleAssignment.valid_from <= now,
                or_(
                    RoleAssignment.valid_until.is_(None),
                    RoleAssignment.valid_until > now,
                ),
            )
        )
    )
    result = await db.execute(assignment_stmt)
    assignments = result.scalars().all()

    role_assignments_summary: List[RoleAssignmentSummary] = []
    permissions_set: Set[str] = set()

    for assignment in assignments:
        tpl = assignment.role_template
        if not tpl or not tpl.is_active:
            continue

        if not assignment.scopes:
            # Unscoped assignments grant no resource access in AuthorizationEvaluator
            continue

        for perm in tpl.permissions:
            permissions_set.add(perm.code)

        for scope in assignment.scopes:
            dept_code = scope.department.code if scope.department else None
            role_assignments_summary.append(
                RoleAssignmentSummary(
                    role_template_code=tpl.code,
                    role_template_name=tpl.name,
                    scope_type=scope.scope_type.value if hasattr(scope.scope_type, "value") else str(scope.scope_type),
                    department_code=dept_code,
                    valid_from=assignment.valid_from,
                    valid_until=assignment.valid_until,
                )
            )

    computed_role = compute_legacy_role(user, assignments)

    snapshot = {
        "membership_id": str(membership.id) if membership else None,
        "user_id": str(user.id),
        "institution_id": str(inst_id) if inst_id else None,
        "authorization_version": "v1.0",
        "validated_at": now.isoformat(),
        "expires_at": (now + timedelta(days=7)).isoformat(),
        "role_assignments": [
            {
                "id": str(assignment.id),
                "role_template_code": assignment.role_template.code,
                "role_template_name": assignment.role_template.name,
                "scopes": [
                    {
                        "scope_type": s.scope_type.value if hasattr(s.scope_type, "value") else str(s.scope_type),
                        "campus_id": str(s.campus_id) if s.campus_id else None,
                        "department_id": str(s.department_id) if s.department_id else None,
                        "department_code": s.department.code if s.department else None,
                        "program_id": str(s.program_id) if s.program_id else None,
                        "class_section_id": str(s.class_section_id) if s.class_section_id else None,
                    }
                    for s in assignment.scopes
                ],
                "permissions": [p.code for p in assignment.role_template.permissions] if (assignment.role_template and assignment.scopes) else [],
                "valid_from": assignment.valid_from.isoformat() if assignment.valid_from else None,
                "valid_until": assignment.valid_until.isoformat() if assignment.valid_until else None,
            }
            for assignment in assignments if assignment.role_template and assignment.role_template.is_active
        ],
        "effective_permissions": sorted(list(permissions_set)),
    }

    return UserContextResponse(
        id=user.id,
        institutional_id=user.institutional_id,
        email=user.email,
        full_name=user.full_name,
        role=computed_role,
        face_registration_state=face_state,
        institution_id=inst_id,
        membership_id=membership.id if membership else None,
        authorization_version="v1.0",
        authorization_snapshot=snapshot,
        role_assignments=role_assignments_summary,
        permissions=sorted(list(permissions_set)),
    )


async def _issue_token_pair(
    user: User,
    user_context: UserContextResponse,
    db: AsyncSession,
) -> TokenResponse:
    """Issue a short-lived JWT access token and a persisted rotating refresh token."""
    jti = str(uuid.uuid4())
    raw_refresh = generate_refresh_token()
    now = datetime.now(timezone.utc)

    rt = RefreshToken(
        user_id=user.id,
        token_hash=hash_refresh_token(raw_refresh),
        jti=jti,
        expires_at=now + timedelta(days=settings.REFRESH_TOKEN_EXPIRE_DAYS),
    )
    db.add(rt)
    await db.flush()

    token = create_access_token(
        subject=str(user.id),
        role=user_context.role.value,
        institutional_id=user.institutional_id,
        jti=jti,
        token_version=user.token_version,
    )

    return TokenResponse(
        access_token=token,
        refresh_token=raw_refresh,
        token_type="bearer",
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        user=user_context,
    )


@router.post(
    "/login",
    response_model=TokenResponse,
    status_code=status.HTTP_200_OK,
    summary="Authenticate user and issue JWT access token",
)
async def login(
    payload: LoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
):
    """
    Authenticate user by institutional ID or email with plaintext password.
    Returns signed JWT access token, rotating refresh token, and user context without leaking account existence.
    """
    username = payload.username.strip()
    rate_key = _client_key(request, username)
    _check_login_rate_limit(rate_key)

    lookup_id = username.lower()
    stmt = (
        select(User)
        .options(selectinload(User.face_profile))
        .where(
            or_(
                func.lower(User.institutional_id) == lookup_id,
                func.lower(User.email) == lookup_id,
            )
        )
    )
    result = await db.execute(stmt)
    user = result.scalar_one_or_none()

    if not user:
        verify_dummy_password(payload.password)
        _record_failed_login(rate_key)
        raise AuthenticationError("Invalid username or password", {"field": "credentials"})

    if not verify_password(payload.password, user.password_hash):
        _record_failed_login(rate_key)
        raise AuthenticationError("Invalid username or password", {"field": "credentials"})

    if user.account_status != AccountStatus.ACTIVE:
        _record_failed_login(rate_key)
        raise AuthenticationError(
            f"User account is {user.account_status.value.lower()}",
            {"account_status": user.account_status.value},
        )

    _clear_failed_login(rate_key)
    user_context = await build_user_context(user, db, request)
    return await _issue_token_pair(user, user_context, db)


@router.post(
    "/refresh",
    response_model=TokenResponse,
    status_code=status.HTTP_200_OK,
    summary="Rotate refresh token and issue a new access token",
)
async def refresh_session(
    payload: RefreshTokenRequest,
    request: Request,
    db: AsyncSession = Depends(get_db_session),
):
    """Validate and rotate an opaque refresh token with reuse detection."""
    token_hash = hash_refresh_token(payload.refresh_token)
    rt = (
        await db.execute(select(RefreshToken).where(RefreshToken.token_hash == token_hash))
    ).scalar_one_or_none()

    if not rt:
        raise AuthenticationError("Invalid refresh token", {"error": "invalid_refresh_token"})

    now = datetime.now(timezone.utc)
    if rt.revoked_at is not None:
        # Reuse detection: revoke all active refresh tokens for this user
        await db.execute(
            update(RefreshToken)
            .where(RefreshToken.user_id == rt.user_id, RefreshToken.revoked_at.is_(None))
            .values(revoked_at=now)
        )
        await db.flush()
        raise AuthenticationError("Refresh token has been revoked", {"error": "refresh_token_revoked"})

    expires_at = rt.expires_at if rt.expires_at.tzinfo else rt.expires_at.replace(tzinfo=timezone.utc)
    if expires_at <= now:
        rt.revoked_at = now
        await db.flush()
        raise AuthenticationError("Refresh token has expired", {"error": "refresh_token_expired"})

    user = (
        await db.execute(
            select(User).options(selectinload(User.face_profile)).where(User.id == rt.user_id)
        )
    ).scalar_one_or_none()
    if not user or user.account_status != AccountStatus.ACTIVE:
        raise AuthenticationError("User account is inactive or missing")

    # Revoke old refresh token and issue rotated pair
    rt.revoked_at = now
    user_context = await build_user_context(user, db, request)
    response = await _issue_token_pair(user, user_context, db)
    new_rt = (
        await db.execute(
            select(RefreshToken).where(RefreshToken.token_hash == hash_refresh_token(response.refresh_token))
        )
    ).scalar_one_or_none()
    if new_rt:
        rt.replaced_by_id = new_rt.id
    await db.flush()
    return response


@router.post(
    "/logout",
    status_code=status.HTTP_200_OK,
    summary="Revoke current access token and refresh token",
)
async def logout(
    payload: Optional[LogoutRequest] = None,
    auth_header: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db_session),
):
    """Immediately revoke the caller's JWT (by jti) and associated refresh token(s).

    Accepts an expired-but-validly-signed Bearer JWT or an owned refresh_token so
    clients signing out after idle expiry still revoke server-side refresh tokens.
    """
    now = datetime.now(timezone.utc)
    jti: Optional[str] = None
    exp_dt = now + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    target_user_id: Optional[uuid.UUID] = None

    if auth_header:
        claims = decode_access_token(auth_header.credentials, verify_exp=False)
        try:
            target_user_id = uuid.UUID(claims["sub"])
        except (ValueError, TypeError) as e:
            raise AuthenticationError("Invalid user UUID in token subject") from e

        user = (await db.execute(select(User).where(User.id == target_user_id))).scalar_one_or_none()
        if not user:
            raise AuthenticationError("User associated with token does not exist")

        token_tv = claims.get("tv")
        if token_tv is not None and token_tv != user.token_version:
            raise AuthenticationError("Access token has been invalidated", {"error": "token_invalidated"})

        jti = claims.get("jti")
        if "exp" in claims:
            exp_dt = datetime.fromtimestamp(int(claims["exp"]), tz=timezone.utc)

        if jti:
            existing_revoked = (
                await db.execute(select(RevokedToken).where(RevokedToken.jti == str(jti)))
            ).scalar_one_or_none()
            if not existing_revoked:
                db.add(
                    RevokedToken(
                        jti=str(jti),
                        user_id=user.id,
                        expires_at=exp_dt,
                        revoked_at=now,
                    )
                )
            await db.execute(
                update(RefreshToken)
                .where(
                    RefreshToken.user_id == user.id,
                    RefreshToken.jti == str(jti),
                    RefreshToken.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )

        if payload and payload.refresh_token:
            rt_hash = hash_refresh_token(payload.refresh_token)
            await db.execute(
                update(RefreshToken)
                .where(
                    RefreshToken.user_id == user.id,
                    RefreshToken.token_hash == rt_hash,
                    RefreshToken.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
    elif payload and payload.refresh_token:
        rt_hash = hash_refresh_token(payload.refresh_token)
        rt = (
            await db.execute(select(RefreshToken).where(RefreshToken.token_hash == rt_hash))
        ).scalar_one_or_none()
        if not rt:
            raise AuthenticationError("Invalid refresh token", {"error": "invalid_refresh_token"})
        if rt.revoked_at is None:
            rt.revoked_at = now
    else:
        raise AuthenticationError("Authorization header missing", {"header": "Authorization"})

    await db.flush()
    return {"message": "Successfully logged out"}


@router.get("/me", response_model=UserContextResponse, summary="Retrieve authenticated user profile")
async def get_current_user_context(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db_session),
):
    return await build_user_context(current_user, db, request)
