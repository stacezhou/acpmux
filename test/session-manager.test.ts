import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { idKey, parseJsonRpc } from "../src/acp/json-rpc.js";
import { SessionManager } from "../src/session/session-manager.js";

describe("JSON-RPC helpers", () => {
  it("keeps numeric and string IDs distinct", () => {
    assert.equal(idKey(1), "n:1");
    assert.equal(idKey("1"), "s:1");
  });

  it("rejects malformed and non-object input", () => {
    assert.equal(parseJsonRpc("not json"), undefined);
    assert.equal(parseJsonRpc("[]"), undefined);
    assert.deepEqual(parseJsonRpc('{"jsonrpc":"2.0","method":"x"}'), { jsonrpc: "2.0", method: "x" });
  });
});

describe("SessionManager", () => {
  it("tracks the upstream ID unchanged and shuts down after the last close", () => {
    const manager = new SessionManager();
    manager.observeClient({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
    const created = manager.observeAgent({ jsonrpc: "2.0", id: 1, result: { sessionId: "agent-session" } });
    assert.equal(created.completedMethod, "session/new");
    assert.deepEqual([...manager.sessions], ["agent-session"]);

    manager.observeClient({ jsonrpc: "2.0", id: 2, method: "session/close", params: { sessionId: "agent-session" } });
    const closed = manager.observeAgent({ jsonrpc: "2.0", id: 2, result: {} });
    assert.equal(closed.shouldShutdown, true);
    assert.equal(manager.sessions.size, 0);
  });

  it("does not mutate sessions when a lifecycle request fails", () => {
    const manager = new SessionManager();
    manager.add("existing");
    manager.observeClient({ id: "close", method: "session/close", params: { sessionId: "existing" } });
    const result = manager.observeAgent({ id: "close", error: { code: -32000, message: "busy" } });
    assert.equal(result.successful, false);
    assert.deepEqual([...manager.sessions], ["existing"]);
  });

  it("handles duplicate and unknown close without negative accounting", () => {
    const manager = new SessionManager();
    manager.add("one");
    manager.observeClient({ id: 1, method: "session/close", params: { sessionId: "missing" } });
    const result = manager.observeAgent({ id: 1, result: {} });
    assert.equal(result.shouldShutdown, false);
    assert.deepEqual([...manager.sessions], ["one"]);
  });
});
