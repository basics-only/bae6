import asyncio
import base64
import json
import time
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from bae6_authn import Authn, AuthnAuthError, AuthnTransportError
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

ISSUER = "https://authn.example"
AUDIENCE = "bae6-ai"
SUB = "prn_" + "a" * 32
ACTOR = "prn_" + "b" * 32
DELEGATION = {
    "act": {"sub": ACTOR, "principal_type": "agent"},
    "delegation_id": "dlg_" + "c" * 32,
    "delegated_resources": ["model:llm"],
    "delegated_actions": ["model:invoke"],
}


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()


def _json64(value: object) -> str:
    return _b64(json.dumps(value).encode())


def _new_key() -> ec.EllipticCurvePrivateKey:
    return ec.generate_private_key(ec.SECP256R1())


def _jwk(key: ec.EllipticCurvePrivateKey, kid: str = "k1") -> dict[str, str]:
    numbers = key.public_key().public_numbers()
    return {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64(numbers.x.to_bytes(32)),
        "y": _b64(numbers.y.to_bytes(32)),
        "kid": kid,
        "alg": "ES256",
        "use": "sig",
    }


def _mint(
    key: ec.EllipticCurvePrivateKey,
    claims: dict[str, Any] | None = None,
    header: dict[str, Any] | None = None,
) -> str:
    signing_input = (
        _json64({"alg": "ES256", "kid": "k1", "typ": "bae6+jwt", **(header or {})})
        + "."
        + _json64(
            {
                "iss": ISSUER,
                "aud": AUDIENCE,
                "sub": SUB,
                "exp": int(time.time()) + 300,
                "jti": "j",
                "txn": "t",
                "tenant_id": "acme",
                "org_path": ["acme", "finance"],
                "principal_type": "user",
                **(claims or {}),
            }
        )
    )
    r, s = decode_dss_signature(key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256())))
    return f"{signing_input}.{_b64(r.to_bytes(32) + s.to_bytes(32))}"


class Request:
    def __init__(self, token: str | None) -> None:
        self.headers = {} if token is None else {"authorization": f"Bearer {token}"}


class Server:
    def __init__(self, key: ec.EllipticCurvePrivateKey | None) -> None:
        self.key = key
        self.calls = 0
        self.down = False

    def handler(self, request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/.well-known/jwks.json"
        self.calls += 1
        if self.down or self.key is None:
            raise httpx.ConnectError("offline")
        return httpx.Response(200, json={"keys": [_jwk(self.key)]})


def _authn(server: Server) -> Authn:
    return Authn("http://authn.test", "secret", transport=httpx.MockTransport(server.handler))


def _run(server: Server, call: Callable[[Authn], Any]) -> Any:
    async def go() -> Any:
        async with _authn(server) as authn:
            return await call(authn)

    return asyncio.run(go())


def _authenticate(authn: Authn, token: str | None) -> Any:
    return authn.authenticate(Request(token), issuer=ISSUER, audience=AUDIENCE)


def test_authenticate_returns_the_claims_of_a_token_signed_by_a_published_key() -> None:
    key = _new_key()
    claims = _run(Server(key), lambda authn: _authenticate(authn, _mint(key)))
    assert claims["sub"] == SUB
    assert claims["org_path"] == ["acme", "finance"]


def test_authenticate_fetches_the_jwks_once_for_many_tokens() -> None:
    key = _new_key()
    server = Server(key)

    async def call(authn: Authn) -> None:
        await _authenticate(authn, _mint(key))
        await _authenticate(authn, _mint(key))

    _run(server, call)
    assert server.calls == 1


def test_authenticate_refuses_a_missing_header_and_every_kind_of_invalid_token_with_a_401() -> None:
    key = _new_key()
    refused = [
        _mint(key, {"aud": "other"}),
        _mint(key, {"iss": "https://evil.example"}),
        _mint(key, {"exp": int(time.time()) - 10}),
        _mint(key, {"nbf": int(time.time()) + 600}),
        _mint(key, {"org_path": ["finance"]}),
        _mint(key, {"sub": "alice@example.com"}),
        _mint(_new_key()),
        _mint(key, header={"alg": "none"}),
        _mint(key, header={"typ": "JWT"}),
        _mint(key, header={"kid": "unknown"}),
        _mint(key, DELEGATION),
        _mint(
            key, {**DELEGATION, "task_id": "task", "act": {"sub": SUB, "principal_type": "agent"}}
        ),
        "not.a.jwt",
        "x",
    ]

    async def call(authn: Authn) -> None:
        with pytest.raises(AuthnAuthError) as missing:
            await _authenticate(authn, None)
        assert (missing.value.status, missing.value.code) == (401, "unauthenticated")
        for token in refused:
            with pytest.raises(AuthnAuthError) as err:
                await _authenticate(authn, token)
            assert (err.value.status, err.value.code) == (401, "invalid_token"), token
        ok = await _authenticate(authn, _mint(key, {**DELEGATION, "task_id": "task"}))
        assert ok["delegation_id"] == DELEGATION["delegation_id"]

    _run(Server(key), call)


def test_authenticate_refetches_an_unknown_kid_at_most_once_per_cooldown() -> None:
    key = _new_key()
    server = Server(key)

    async def call(authn: Authn) -> None:
        for _ in range(3):
            with pytest.raises(AuthnAuthError):
                await _authenticate(authn, _mint(key, header={"kid": "rotated"}))

    _run(server, call)
    assert server.calls == 1


def test_authenticate_raises_a_transport_error_not_a_401_when_keys_cannot_be_loaded() -> None:
    async def call(authn: Authn) -> None:
        with pytest.raises(AuthnTransportError):
            await _authenticate(authn, _mint(_new_key()))

    _run(Server(None), call)


def test_authenticate_keeps_verifying_with_cached_keys_for_an_hour_while_authn_is_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1000.0]
    monkeypatch.setattr("bae6_authn.client.time", SimpleNamespace(monotonic=lambda: now[0]))
    key = _new_key()
    server = Server(key)
    token = _mint(key, {"exp": int(time.time()) + 4 * 3600})

    async def call(authn: Authn) -> None:
        await _authenticate(authn, token)
        server.down = True
        now[0] += 11 * 60
        assert (await _authenticate(authn, token))["sub"] == SUB
        now[0] += 61 * 60
        with pytest.raises(AuthnTransportError):
            await _authenticate(authn, token)

    _run(server, call)
