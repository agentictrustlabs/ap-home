# /// script
# requires-python = ">=3.10"
# dependencies = ["a2a-sdk==1.4.0"]
# ///
"""Read the Faithnet Estate directory through the released Town card with the A2A SDK."""

import asyncio
import json
import sys
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path
from uuid import uuid4

import httpx
from a2a.client import A2ACardResolver, ClientConfig, ClientFactory
from a2a.types import AgentCard, SendMessageRequest
from google.protobuf.json_format import MessageToDict, ParseDict


async def verify(release_path: Path) -> None:
    release = json.loads(release_path.read_text())
    origin = "https://town.faithnet.io"
    assert release["origin"] == origin
    binding = release["smartAgentBinding"]["binding"]
    assert binding["cardUri"] == origin + "/.well-known/agent-card.json"
    async with httpx.AsyncClient(timeout=45) as http:
        card = await A2ACardResolver(http, origin).get_agent_card()
        assert card == ParseDict(release["card"], AgentCard()) and card.signatures
        interface, = card.supported_interfaces
        assert (interface.url, interface.protocol_binding, interface.protocol_version) == (origin + "/a2a", "JSONRPC", "1.0")
        assert any(skill.id == "town.estate" for skill in card.skills)
        client = ClientFactory(ClientConfig(streaming=False, httpx_client=http)).create(card)
        request = ParseDict({"message": {"messageId": str(uuid4()), "role": "ROLE_USER", "parts": [
            {"data": {"skill": "town.estate", "id": "faithnet"}, "mediaType": "application/json"}
        ]}}, SendMessageRequest())
        try:
            events = [event async for event in client.send_message(request)]
        finally:
            await client.close()
    event, = events
    if event.HasField("message"):
        parts = event.message.parts
    else:
        assert event.HasField("task")
        parts = [part for artifact in event.task.artifacts for part in artifact.parts]
    directory, = [MessageToDict(part.data) for part in parts if part.HasField("data")]
    assert directory["estate"]["id"] == "faithnet" and isinstance(directory["mcpServers"], list)
    print(json.dumps({"observedAt": datetime.now(timezone.utc).isoformat(), "sdk": "a2a-sdk",
                      "sdkVersion": version("a2a-sdk"), "protocol": interface.protocol_version,
                      "binding": interface.protocol_binding, "endpoint": interface.url,
                      "cardRelease": release["releaseId"], "town": binding["canonicalAgentId"],
                      "skill": "town.estate", "estate": directory["estate"]["id"],
                      "declaredMcpServers": len(directory["mcpServers"]), "requestMessageId": request.message.message_id}))


if __name__ == "__main__":
    asyncio.run(verify(Path(sys.argv[1])))
