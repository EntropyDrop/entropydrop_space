# Agent Build

[spaceAPI](../../server/space/agent/spaceAPI.md) · [entityAPI](../../engine/docs/generated/api-v2.md)

entityAPI is the runtime interface called by entity code through `self` / `ctx`; spaceAPI is the HTTP interface used by agents and clients.

The HUD **AGENT BUILD** entry replaces the retired AI BUILD assistant. It provides connection instructions and spaceAPI key management for an external agent; it does not call a model or generate BuildPlan JSON in the browser. The entity code editor's AI assistant is unchanged.

## Flow

1. Open **AGENT BUILD** in the HUD.
2. Copy **Agent Prompt** to your external agent. The prompt contains the configured Space backend URL and public Skill link, never a credential.
3. Sign in and enter online Space to create a spaceAPI key, or use an existing key. Give the key only to an agent you trust when it asks.
4. Describe the structure or entity to build. The agent reads the public Skill and uses authenticated spaceAPI requests to locate the player and perform supported operations.
5. Keep Space open for position updates and browser-executed entities. Stop entities before editing; backend ownership, revision checks, and quotas remain enforced.
6. Revoke the key in this panel or Global Settings → API when it is no longer needed.

All existing and new spaceAPI keys have full Space permissions. A spaceAPI key is not a model-provider API key. Opening the panel does not create or revoke keys. Offline users can read and copy the instructions, but API key management and remote builds require online Space. A localhost backend is reachable only by an agent on the same machine.

## Legacy BuildPlan V1 (removed)

The former in-browser `SpaceBuilder` and `BuildAgent` BuildPlan libraries and their model-chat, hologram-preview, confirmation, cancellation, and undo workflow have been retired and removed from the client codebase. External agents should use [spaceAPI](../../server/space/agent/spaceAPI.md) and [entityAPI](../../engine/docs/generated/api-v2.md) instead.
