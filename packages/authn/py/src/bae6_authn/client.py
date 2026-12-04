import asyncio
import re
import time
from urllib.parse import quote
from dataclasses import dataclass
from types import TracebackType
from typing import Literal, Protocol, Self, Unpack, cast, get_args

import httpx
from bae6_authn._verify import InvalidToken, Jwk, check_signature, claims_of, decode, key_from_jwk
from bae6_sdk_core import Credentials, Errors, Options, parse_json
from bae6_sdk_core import Transport as CoreTransport
from bae6_sdk_core.identity import Bae6TokenClaims, Principal, PrincipalType

_BEARER = re.compile(r"^Bearer ([\x21-\x7e]{1,4096})$")
_TOKEN_TYPE = "bae6+jwt"
_MAX_JWKS_KEYS = 20
_JWKS_MAX_AGE = 10 * 60.0
_JWKS_COOLDOWN = 30.0
_JWKS_MAX_STALE = 60 * 60.0


class _Headers(Protocol):
    def get(self, key: str, /) -> str | None: ...


class IncomingRequest(Protocol):
    """Anything with request headers: a Starlette or Flask request, or an object wrapping a dict of lowercase names."""

    @property
    def headers(self) -> _Headers: ...


_SUBJECT_TYPES = {
    "session": "urn:bae6:params:oauth:token-type:session",
    "jwt": "urn:ietf:params:oauth:token-type:jwt",
    "access_token": "urn:ietf:params:oauth:token-type:access_token",
}


class AuthnError(Exception):
    pass


class AuthnApiError(AuthnError):
    def __init__(self, status: int, code: str | None, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class AuthnAuthError(AuthnApiError):
    """401 or 403: a bad client secret or bearer token."""


class AuthnValidationError(AuthnApiError):
    """400: authn refused the request or its subject token."""


class AuthnTransportError(AuthnError):
    pass


class AuthnTimeoutError(AuthnTransportError):
    pass


@dataclass(frozen=True)
class Token:
    access_token: str
    expires_in: int


@dataclass(frozen=True)
class Delegation:
    delegation_id: str
    expires_at: str
    token: Token


@dataclass(frozen=True)
class Me:
    principal: Principal
    org_path: list[str]


def _str(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _http_error(status: int, content: bytes) -> AuthnApiError:
    parsed = parse_json(content)
    body = parsed if isinstance(parsed, dict) else {}
    code = _str(body.get("error")) or _str(body.get("code"))
    error_type = (
        AuthnValidationError
        if status == 400
        else AuthnAuthError
        if status in (401, 403)
        else AuthnApiError
    )
    detail = f" ({code})" if code else ""
    return error_type(status, code, f"authn returned HTTP {status}{detail}")


def _is_principal(value: object) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get("id"), str)
        and isinstance(value.get("tenantId"), str)
        and value.get("type") in get_args(PrincipalType)
        and value.get("status") in ("active", "disabled", "deprovisioned")
    )


def _refused(code: Literal["unauthenticated", "invalid_token"]) -> AuthnAuthError:
    return AuthnAuthError(401, code, f"authn token refused ({code})")


def _invalid_response() -> AuthnApiError:
    return AuthnApiError(200, "invalid_response", "authn returned an unusable response")


_ERRORS = Errors(
    timeout=lambda seconds: AuthnTimeoutError(f"authn did not answer within {seconds} s"),
    unreachable=lambda name: AuthnTransportError(f"could not reach authn ({name})"),
    too_large=lambda: AuthnTransportError("the authn response is too large"),
    api=_http_error,
)


class Authn:
    """Async authn client; `credentials` is this client's authn client secret."""

    def __init__(
        self,
        base_url: str,
        credentials: Credentials,
        timeout: float = 5.0,
        transport: httpx.AsyncBaseTransport | None = None,
        **options: Unpack[Options],
    ) -> None:
        self._http = CoreTransport(
            base_url, credentials, timeout=timeout, errors=_ERRORS, transport=transport, **options
        )
        self._keys: dict[str, Jwk] = {}
        self._fetched_at = float("-inf")
        self._next_refresh = 0.0
        self._loading: asyncio.Future[None] | None = None

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    async def authenticate(
        self, request: IncomingRequest, *, issuer: str, audience: str
    ) -> Bae6TokenClaims:
        """Verify the request's bae6 bearer token locally against authn's JWKS and return its claims.

        authn is called only to load or refresh keys, never per request. Raises AuthnAuthError
        (401) for a missing or invalid token. Keys are cached for 10 minutes and an unknown
        `kid` refetches at most every 30 s; if authn is unreachable, cached keys keep working
        for up to an hour.
        """
        match = _BEARER.match(request.headers.get("authorization") or "")
        if not match:
            raise _refused("unauthenticated")
        try:
            decoded = decode(match[1])
            kid = decoded.header.get("kid")
            if decoded.header.get("typ") != _TOKEN_TYPE or not isinstance(kid, str):
                raise InvalidToken("bad header")
            jwk = await self._key_for(kid)
            if jwk is None or decoded.header.get("alg") != jwk.alg:
                raise InvalidToken("unknown key")
            check_signature(decoded, jwk)
            return claims_of(decoded.payload, issuer=issuer, audience=audience)
        except InvalidToken:
            raise _refused("invalid_token") from None

    async def _key_for(self, kid: str) -> Jwk | None:
        now = time.monotonic()
        unknown = kid not in self._keys
        if unknown or now - self._fetched_at > _JWKS_MAX_AGE:
            if self._loading is None and now >= self._next_refresh:
                self._next_refresh = now + _JWKS_COOLDOWN
                self._loading = asyncio.ensure_future(self._refresh_keys())
            if self._loading is not None:
                try:
                    await asyncio.shield(self._loading)
                except AuthnError:
                    if unknown or now - self._fetched_at > _JWKS_MAX_STALE:
                        raise
        return self._keys.get(kid)

    async def _refresh_keys(self) -> None:
        try:
            body = await self._http.json("GET", "/.well-known/jwks.json")
            if not isinstance(body, dict) or not isinstance(body.get("keys"), list):
                raise _invalid_response()
            parsed = (key_from_jwk(raw) for raw in body["keys"][:_MAX_JWKS_KEYS])
            self._keys = {jwk.kid: jwk for jwk in parsed if jwk is not None}
            self._fetched_at = time.monotonic()
        finally:
            self._loading = None

    async def exchange_token(
        self,
        *,
        subject_token: str,
        subject_token_type: Literal["session", "jwt", "access_token"],
        audience: str,
    ) -> Token:
        """RFC 8693 exchange of a session cookie value, a bae6 token or a workload's provider token for a token for `audience`."""
        if subject_token_type not in _SUBJECT_TYPES:
            raise ValueError('subject_token_type must be "session", "jwt" or "access_token"')
        body = await self._http.json(
            "POST",
            "/auth/token",
            retry=True,
            form={
                "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
                "subject_token": subject_token,
                "subject_token_type": _SUBJECT_TYPES[subject_token_type],
                "audience": audience,
            },
        )
        if not isinstance(body, dict):
            raise _invalid_response()
        token = body.get("access_token")
        expires_in = body.get("expires_in")
        if (
            not isinstance(token, str)
            or body.get("token_type") != "Bearer"
            or type(expires_in) is not int
            or expires_in < 1
        ):
            raise _invalid_response()
        return Token(access_token=token, expires_in=expires_in)

    async def me(self, token: str) -> Me:
        """The principal behind `token`, a bae6 token issued to `bae6-authn`."""
        if token == "":
            raise ValueError("token must not be empty")
        body = await self._http.json(
            "GET", "/auth/me", headers={"authorization": f"Bearer {token}"}
        )
        if not isinstance(body, dict):
            raise _invalid_response()
        principal = body.get("principal")
        org_path = body.get("orgPath")
        if (
            not _is_principal(principal)
            or not isinstance(org_path, list)
            or not 1 <= len(org_path) <= 32
            or not all(isinstance(p, str) for p in org_path)
        ):
            raise _invalid_response()
        return Me(principal=cast(Principal, principal), org_path=org_path)

    async def revoke_delegation(self, delegation_id: str, token: str) -> None:
        if re.fullmatch(r"dlg_[0-9a-f]{32}", delegation_id) is None or not token:
            raise ValueError("A delegation ID and bearer token are required.")
        response = await self._http.raw(
            "POST",
            f"/v1/delegations/{delegation_id}/revoke",
            headers={"authorization": f"Bearer {token}"},
        )
        if response.status_code != 204:
            raise _invalid_response()

    async def create_delegation(
        self,
        token: str,
        *,
        actor_principal_id: str,
        application_id: str,
        task_id: str,
        allowed_resources: list[str],
        allowed_actions: list[str],
        expires_in_seconds: int,
        audience: str,
        parent_delegation_id: str | None = None,
        approved_actions: list[str] | None = None,
    ) -> Delegation:
        """Delegates a task scope to an actor; `token` is the caller's bae6-authn token."""
        if not token:
            raise ValueError("token must not be empty")
        payload: dict[str, object] = {
            "actorPrincipalId": actor_principal_id,
            "applicationId": application_id,
            "taskId": task_id,
            "allowedResources": allowed_resources,
            "allowedActions": allowed_actions,
            "expiresInSeconds": expires_in_seconds,
            "audience": audience,
        }
        if parent_delegation_id is not None:
            payload["parentDelegationId"] = parent_delegation_id
        if approved_actions is not None:
            payload["approvedActions"] = approved_actions
        body = await self._http.json(
            "POST",
            "/v1/delegations",
            headers={"authorization": f"Bearer {token}"},
            body=payload,
        )
        issued = body.get("token") if isinstance(body, dict) else None
        delegation_id = body.get("delegationId") if isinstance(body, dict) else None
        expires_at = body.get("expiresAt") if isinstance(body, dict) else None
        access = issued.get("access_token") if isinstance(issued, dict) else None
        expires_in = issued.get("expires_in") if isinstance(issued, dict) else None
        if (
            not isinstance(delegation_id, str)
            or re.fullmatch(r"dlg_[0-9a-f]{32}", delegation_id) is None
            or not isinstance(expires_at, str)
            or not isinstance(access, str)
            or type(expires_in) is not int
            or expires_in < 1
        ):
            raise _invalid_response()
        return Delegation(
            delegation_id=delegation_id,
            expires_at=expires_at,
            token=Token(access_token=access, expires_in=expires_in),
        )

    async def place_principal(
        self, *, tenant_id: str, principal_id: str, principal_type: str, org_path: list[str]
    ) -> list[str]:
        """Moves a principal to `org_path`; needs the placement client secret."""
        body = await self._http.json(
            "PUT",
            f"/admin/principals/{quote(principal_id, safe='')}/org-path",
            body={"tenantId": tenant_id, "principalType": principal_type, "orgPath": org_path},
        )
        stored = body.get("orgPath") if isinstance(body, dict) else None
        if not isinstance(stored, list) or not all(isinstance(p, str) for p in stored):
            raise _invalid_response()
        return stored

    async def allow_delegation_application(
        self, *, tenant_id: str, client_application_id: str, application_id: str
    ) -> None:
        await self._delegation_application("PUT", tenant_id, client_application_id, application_id)

    async def withdraw_delegation_application(
        self, *, tenant_id: str, client_application_id: str, application_id: str
    ) -> None:
        await self._delegation_application(
            "DELETE", tenant_id, client_application_id, application_id
        )

    async def _delegation_application(
        self, method: str, tenant_id: str, client_application_id: str, application_id: str
    ) -> None:
        body = await self._http.json(
            method,
            "/admin/tenants/"
            f"{quote(tenant_id, safe='')}/delegation-applications/"
            f"{quote(client_application_id, safe='')}/{quote(application_id, safe='')}",
        )
        if not isinstance(body, dict) or (
            body.get("tenantId"),
            body.get("clientApplicationId"),
            body.get("applicationId"),
        ) != (tenant_id, client_application_id, application_id):
            raise _invalid_response()
