"""Setup reads for tests that need a dashboard token, not a latency probe."""

import asyncio


async def dashboard_token(client):
    # The first coalesced read can outlive the dashboard's cold read budget.
    # Never retry writes, unexpected failures, or malformed successes.
    async with asyncio.timeout(3):
        while True:
            response = await client.get("/api/status")
            if response.status_code != 503:
                assert response.status_code == 200, response.text
                return response.json()["csrf_token"]
            assert response.json() == {
                "detail": "Dashboard storage is busy; retry shortly"
            }
            await asyncio.sleep(0.05)
