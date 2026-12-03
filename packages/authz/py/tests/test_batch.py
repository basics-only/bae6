import asyncio
import json
from collections.abc import Awaitable, Callable

import httpx
import pytest
from bae6_authz import Authz, AuthzAuthError, TenantResource

Handler = Callable[[httpx.Request], Awaitable[httpx.Response]]


def resource(i: int) -> TenantResource:
    return TenantResource("model", f"m{i}")


def index_of(request: httpx.Request) -> int:
    return int(json.loads(request.content)["resourceId"][1:])


def run_batch(handler: Handler, resources: list[TenantResource]):
    async def go():
        async with Authz(
            "http://authz.test", lambda: "t", "crm", transport=httpx.MockTransport(handler)
        ) as authz:
            return await authz.batch(resources)

    return asyncio.run(go())


def test_batch_returns_one_decision_per_resource_in_input_order_with_at_most_10_in_flight() -> None:
    in_flight = 0
    peak = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal in_flight, peak
        in_flight += 1
        peak = max(peak, in_flight)
        await asyncio.sleep(0.005 - 0.001 * (index_of(request) % 5))
        in_flight -= 1
        return httpx.Response(200, json={"allowed": index_of(request) % 2 == 0})

    results = run_batch(handler, [resource(i) for i in range(25)])
    assert [r.status for r in results] == ["allow" if i % 2 == 0 else "deny" for i in range(25)]
    assert peak == 10


def test_batch_marks_an_item_authz_could_not_decide_indeterminate_and_still_decides_the_rest() -> (
    None
):
    async def handler(request: httpx.Request) -> httpx.Response:
        if index_of(request) == 1:
            return httpx.Response(503, json={"code": "x", "message": "m", "requestId": "r"})
        return httpx.Response(200, json={"allowed": True})

    results = run_batch(handler, [resource(0), resource(1), resource(2)])
    assert [(r.allowed, r.status) for r in results] == [
        (True, "allow"),
        (False, "indeterminate"),
        (True, "allow"),
    ]


def test_batch_raises_when_the_credential_is_refused_instead_of_denying_every_item() -> None:
    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, json={"code": "forbidden", "message": "m", "requestId": "r"})

    with pytest.raises(AuthzAuthError):
        run_batch(handler, [resource(0), resource(1)])


@pytest.mark.parametrize("count", [0, 51])
def test_batch_refuses_an_empty_or_oversized_list_without_calling_authz(count: int) -> None:
    async def handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("must not be called")

    with pytest.raises(ValueError):
        run_batch(handler, [resource(i) for i in range(count)])
