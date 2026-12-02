import base64
import json
import re
import time
from dataclasses import dataclass
from typing import Any, Literal, cast

from bae6_sdk_core.identity import Bae6TokenClaims
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

_PRINCIPAL_TYPES = {"user", "group", "service", "application", "agent"}
_PRINCIPAL_ID = re.compile(r"^prn_[0-9a-f]{32}$")
_DELEGATION_ID = re.compile(r"^dlg_[0-9a-f]{32}$")
_RESOURCE = re.compile(
    r"^(application|api|model|agent|prompt|mcp_server|tool|dataset|document|service):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
)
_ACTION = re.compile(r"^[a-z][a-z0-9_]{0,31}:[a-z][a-z0-9_]{0,31}$")


class InvalidToken(Exception):
    pass


@dataclass(frozen=True)
class Jwk:
    kid: str
    alg: Literal["ES256", "EdDSA"]
    key: ec.EllipticCurvePublicKey | ed25519.Ed25519PublicKey


@dataclass(frozen=True)
class Decoded:
    header: dict[str, Any]
    payload: dict[str, Any]
    signing_input: bytes
    signature: bytes


def _b64url(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def key_from_jwk(jwk: object) -> Jwk | None:
    if not isinstance(jwk, dict) or not isinstance(jwk.get("kid"), str):
        return None
    try:
        if jwk.get("alg") == "ES256" and jwk.get("kty") == "EC" and jwk.get("crv") == "P-256":
            numbers = ec.EllipticCurvePublicNumbers(
                int.from_bytes(_b64url(jwk["x"])),
                int.from_bytes(_b64url(jwk["y"])),
                ec.SECP256R1(),
            )
            return Jwk(jwk["kid"], "ES256", numbers.public_key())
        if jwk.get("alg") == "EdDSA" and jwk.get("kty") == "OKP" and jwk.get("crv") == "Ed25519":
            return Jwk(
                jwk["kid"], "EdDSA", ed25519.Ed25519PublicKey.from_public_bytes(_b64url(jwk["x"]))
            )
    except (KeyError, TypeError, ValueError):
        return None
    return None


def decode(token: str) -> Decoded:
    parts = token.split(".")
    if len(parts) != 3:
        raise InvalidToken("not a compact JWT")
    try:
        header = json.loads(_b64url(parts[0]))
        payload = json.loads(_b64url(parts[1]))
        signature = _b64url(parts[2])
    except ValueError as error:
        raise InvalidToken("not a JWT") from error
    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise InvalidToken("not a JWT")
    return Decoded(header, payload, f"{parts[0]}.{parts[1]}".encode("ascii"), signature)


def check_signature(decoded: Decoded, jwk: Jwk) -> None:
    try:
        if jwk.alg == "ES256":
            if len(decoded.signature) != 64:
                raise InvalidToken("bad signature")
            der = encode_dss_signature(
                int.from_bytes(decoded.signature[:32]), int.from_bytes(decoded.signature[32:])
            )
            cast(ec.EllipticCurvePublicKey, jwk.key).verify(
                der, decoded.signing_input, ec.ECDSA(hashes.SHA256())
            )
        else:
            cast(ed25519.Ed25519PublicKey, jwk.key).verify(decoded.signature, decoded.signing_input)
    except InvalidSignature as error:
        raise InvalidToken("bad signature") from error


def _scope_list(value: object, pattern: re.Pattern[str]) -> bool:
    return (
        isinstance(value, list)
        and 1 <= len(value) <= 16
        and len(set(value)) == len(value)
        and all(isinstance(v, str) and pattern.match(v) for v in value)
    )


def _is_str(value: object, pattern: re.Pattern[str] | None = None) -> bool:
    return isinstance(value, str) and (pattern is None or bool(pattern.match(value)))


def claims_of(payload: dict[str, Any], *, issuer: str, audience: str) -> Bae6TokenClaims:
    now = time.time()
    exp, nbf, sub = payload.get("exp"), payload.get("nbf"), payload.get("sub")
    if payload.get("iss") != issuer:
        raise InvalidToken("wrong issuer")
    if payload.get("aud") != audience:
        raise InvalidToken("wrong audience")
    if type(exp) not in (int, float) or exp <= now:
        raise InvalidToken("expired")
    if nbf is not None and (type(nbf) not in (int, float) or nbf > now):
        raise InvalidToken("not yet valid")
    if not _is_str(sub, _PRINCIPAL_ID):
        raise InvalidToken("bad subject")
    if not _is_str(payload.get("jti")) or not _is_str(payload.get("txn")):
        raise InvalidToken("bad identifiers")
    tenant, path = payload.get("tenant_id"), payload.get("org_path")
    if (
        not isinstance(tenant, str)
        or not isinstance(path, list)
        or not 1 <= len(path) <= 32
        or not all(isinstance(unit, str) for unit in path)
        or path[0] != tenant
    ):
        raise InvalidToken("bad tenant")
    if payload.get("principal_type") not in _PRINCIPAL_TYPES:
        raise InvalidToken("bad principal type")
    act = payload.get("act")
    delegation = [act, payload.get("delegation_id"), payload.get("delegated_resources")]
    delegation.append(payload.get("delegated_actions"))
    if any(claim is not None for claim in delegation):
        if (
            not _is_str(payload.get("delegation_id"), _DELEGATION_ID)
            or not _is_str(payload.get("task_id"))
            or not isinstance(act, dict)
            or not _is_str(act.get("sub"), _PRINCIPAL_ID)
            or act["sub"] == sub
            or act.get("principal_type") not in ("agent", "service")
            or not _scope_list(payload.get("delegated_resources"), _RESOURCE)
            or not _scope_list(payload.get("delegated_actions"), _ACTION)
        ):
            raise InvalidToken("bad delegation")
    return cast(Bae6TokenClaims, payload)
