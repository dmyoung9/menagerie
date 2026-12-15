"""Cold dashboard reads for tests of content rather than latency."""

import asyncio


async def cold_read(client, path):
    # The first coalesced read can outlive the dashboard's cold read budget.
    # Never retry writes, unexpected failures, or malformed successes.
    async with asyncio.timeout(3):
        while True:
            response = await client.get(path)
            if response.status_code != 503:
                assert response.status_code == 200, response.text
                return response.json()
            assert response.json() == {
                "detail": "Dashboard storage is busy; retry shortly"
            }
            await asyncio.sleep(0.05)


async def dashboard_token(client):
    return (await cold_read(client, "/api/status"))["csrf_token"]
