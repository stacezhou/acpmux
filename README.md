# acpmux

`acpmux` is a persistent, local multiplexer for the stable Agent Client Protocol (ACP) v1. It sits between an ACP client and an ACP agent, keeping the agent and its ACP connection alive when the client disconnects.

Think of it as `tmux` for ACP connections:

```text
ACP client  <— stdio —>  acpmux adapter  <— Unix socket —>  acpmux daemon  <— stdio —>  ACP agent
```

## Install and build

Node.js 20 or later is required.

```bash
npm install
npm run build
npm link
```

## Use

Start or attach to a named agent daemon:

```bash
acpx --acp-agent "acpmux codex-acp --name work"
```

If agent arguments contain their own `--name`, use the unambiguous delimiter form:

```bash
acpmux --name work -- codex-acp --name agent-side-name
```

Management commands:

```bash
acpmux list
acpmux status work
acpmux attach work
acpmux kill work
```

Set `ACPMUX_HOME` or pass `--home <directory>` to move the registry from `~/.acpmux`.

## Lifecycle

- A named daemon owns one ACP agent process and one persistent agent connection.
- Only one client is active at a time. A new attachment disconnects the previous one.
- Client disconnection does not stop the agent.
- Agent notifications and agent-originated requests emitted without a ready client are retained in an in-memory FIFO and replayed after the next successful `session/new`, `session/load`, or `session/resume` response. A response belonging to a disconnected client is not delivered to a replacement client that has no matching request.
- The mux tracks the agent's original session IDs without translating them.
- A successful close of the final tracked session stops the daemon.
- `kill` is administrative: it asks the agent to close tracked sessions, then terminates it after a short grace period.

Metadata, PID files, the Unix socket, and agent stderr logs live below `~/.acpmux/<name>/`. ACP messages and conversation history are never written there. The offline FIFO defaults to 64 MiB; set `ACPMUX_MAX_BUFFER_BYTES` to a different byte limit. Overflow stops the daemon instead of silently losing or truncating protocol messages.

## Scope and limitations

The first version is Unix-only and intentionally local. It does not orchestrate agents, restart a failed agent, persist conversation history, recover buffers after daemon death, provide remote transports, or implement ACP v2 draft semantics. Offline buffering is memory-only and bounded to protect the user session from a noisy or malicious agent.

The daemon directory and socket are user-only (`0700` and `0600`). Anyone who can act as the same operating-system user can attach to the daemon; there is no additional authentication layer in v1.

## Development

```bash
npm run typecheck
npm run lint
npm test
```
