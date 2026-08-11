import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let initializeCount = 0;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

lines.on("line", (line) => {
  const message = JSON.parse(line) as Record<string, unknown>;
  const method = message.method;
  const params = message.params as Record<string, unknown> | undefined;
  if (method === "initialize") {
    initializeCount += 1;
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: "mock-agent", version: "1.0.0" },
        _meta: { initializeCount },
      },
    });
  } else if (method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "stable-session" } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "stable-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "offline-output" } } } });
      send({ jsonrpc: "2.0", id: "agent-permission", method: "session/request_permission", params: { sessionId: "stable-session", toolCall: { toolCallId: "tool-1" }, options: [] } });
    }, 200);
  } else if (method === "session/resume") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  } else if (method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  } else if (message.id === "agent-permission" && method === undefined) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "stable-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "permission-response-received" } } } });
  } else if (method === "session/prompt") {
    const respond = (): void => send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", echoed: params?.prompt } });
    if (JSON.stringify(params?.prompt).includes("delayed")) setTimeout(respond, 500);
    else respond();
  }
});
