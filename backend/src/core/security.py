# Copyright 2026 Nikhil Soniya
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime, timedelta, timezone
import hashlib
import secrets
from typing import Any, Dict, Optional
import uuid
import jwt
from passlib.context import CryptContext

from src.config import get_settings
from src.core.exceptions import AuthenticationError

settings = get_settings()

pwd_context = CryptContext(
    schemes=["argon2", "bcrypt"],
    deprecated="auto",
)

# Precomputed dummy hash for constant-time verification when user is not found
_DUMMY_PASSWORD_HASH: str = pwd_context.hash("dummy-timing-protection-password")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a plain password against a stored hash."""
    return pwd_context.verify(plain_password, hashed_password)


def verify_dummy_password(plain_password: str) -> bool:
    """Run constant-time password verification against a dummy hash to prevent timing enumeration."""
    return pwd_context.verify(plain_password, _DUMMY_PASSWORD_HASH)


def get_password_hash(password: str) -> str:
    """Generate an Argon2 password hash."""
    return pwd_context.hash(password)


def generate_refresh_token() -> str:
    """Generate a cryptographically random opaque refresh token."""
    return secrets.token_urlsafe(48)


def hash_refresh_token(raw_token: str) -> str:
    """Compute SHA-256 hex digest for storing/looking up refresh tokens."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def create_access_token(
    subject: str,
    role: str,
    institutional_id: str,
    expires_delta: Optional[timedelta] = None,
    extra_claims: Optional[Dict[str, Any]] = None,
    jti: Optional[str] = None,
    token_version: int = 1,
) -> str:
    """Create a signed JWT access token with standardized claims including jti and tv."""
    now = datetime.now(timezone.utc)
    if expires_delta:
        expire = now + expires_delta
    else:
        expire = now + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)

    to_encode: Dict[str, Any] = {
        "sub": str(subject),
        "role": str(role),
        "institutional_id": str(institutional_id),
        "jti": jti or str(uuid.uuid4()),
        "tv": token_version,
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }

    if extra_claims:
        to_encode.update(extra_claims)

    encoded_jwt = jwt.encode(
        to_encode,
        settings.SECRET_KEY,
        algorithm=settings.JWT_ALGORITHM,
    )
    return encoded_jwt


def decode_access_token(token: str, verify_exp: bool = True) -> Dict[str, Any]:
    """Decode and validate a JWT access token, returning the payload claims."""
    try:
        payload = jwt.decode(
            token,
            settings.SECRET_KEY,
            algorithms=[settings.JWT_ALGORITHM],
            options={"verify_exp": verify_exp},
        )
    except jwt.ExpiredSignatureError as e:
        raise AuthenticationError("Access token has expired", {"error": "token_expired"}) from e
    except jwt.InvalidTokenError as e:
        raise AuthenticationError("Invalid access token", {"error": "invalid_token"}) from e

    # Validate essential claims
    if "sub" not in payload or "role" not in payload or "institutional_id" not in payload:
        raise AuthenticationError(
            "Access token is missing required claims (sub, role, institutional_id)",
            {"missing_claims": True},
        )

    return payload
