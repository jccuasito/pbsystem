"""Local-only MCP smoke test; creates and removes one synthetic memory note.

Run with .data/mnemosyne/venv/Scripts/python.exe scripts/test-project-memory.py
"""

import asyncio
import json
from pathlib import Path
import sys
import uuid

from mcp.client import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

ROOT = Path(__file__).resolve().parent.parent


async def connect(action):
    params = StdioServerParameters(
        command=sys.executable,
        args=["-I", str(ROOT / ".codex/mnemosyne-local.py"), "mcp"],
        cwd=str(ROOT),
        # Verify inherited settings cannot redirect this project's storage.
        env={"MNEMOSYNE_DATA_DIR": str(ROOT / ".data/unused-memory-test-path")},
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write, read_timeout_seconds=25) as session:
            await session.initialize()
            listing = await session.list_tools()
            assert {
                "mnemosyne_remember", "mnemosyne_recall",
                "mnemosyne_forget", "mnemosyne_stats",
            } <= {tool.name for tool in listing.tools}
            return await action(session)


async def call(session, name, arguments):
    result = await session.call_tool(name, arguments)
    assert not result.is_error, result
    payload = json.loads(result.content[0].text)
    assert payload.get("status") not in {"error", "filtered"}, payload
    return payload


async def main():
    token = "continuitycheck" + uuid.uuid4().hex

    async def store(session):
        return await call(session, "mnemosyne_remember", {
            "content": token + ": temporary persistence test note.",
            "scope": "global", "importance": 0.9,
        })

    written = await connect(store)
    try:
        async def recall(session):
            payload = await call(session, "mnemosyne_recall", {
                "query": token, "limit": 5,
            })
            assert token in json.dumps(payload), payload
        await connect(recall)
    finally:
        async def cleanup(session):
            payload = await call(session, "mnemosyne_forget", {
                "memory_id": written["memory_id"],
            })
            assert payload.get("status") == "deleted", payload
        await connect(cleanup)

    async def check_removed(session):
        payload = await call(session, "mnemosyne_recall", {
            "query": token, "limit": 5,
        })
        assert token not in json.dumps(payload), payload
    await connect(check_removed)
    assert not (ROOT / ".data/unused-memory-test-path").exists()
    print(json.dumps({
        "mcpHandshake": True,
        "requiredTools": True,
        "save": True,
        "recallAfterServerRestart": True,
        "testNoteRemoved": True,
        "storageIsolation": True,
    }))


if __name__ == "__main__":
    asyncio.run(main())
