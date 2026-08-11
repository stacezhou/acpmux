import assert from "node:assert/strict";
import { execFile as execFileCallback, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { afterEach, describe, it } from "node:test";

const cli = resolve("build/src/cli.js");
const mockAgent = resolve("build/test/fixtures/mock-agent.js");
const children = new Set<ChildProcessWithoutNullStreams>();
const execFile = promisify(execFileCallback);
const daemons: Array<{ home: string; name: string }> = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await execFile(process.execPath, [cli, "--home", daemon.home, "kill", daemon.name]).catch(() => undefined);
  }
  for (const child of children) child.kill("SIGKILL");
  children.clear();
});

function start(args: string[]): { child: ChildProcessWithoutNullStreams; messages: Record<string, unknown>[]; waitFor: (predicate: (message: Record<string, unknown>) => boolean, timeout?: number) => Promise<Record<string, unknown>> } {
  const child = spawn(process.execPath, [cli, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<{ predicate: (message: Record<string, unknown>) => boolean; resolve: (message: Record<string, unknown>) => void }> = [];
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    messages.push(message);
    const match = waiters.find((waiter) => waiter.predicate(message));
    if (match) {
      waiters.splice(waiters.indexOf(match), 1);
      match.resolve(message);
    }
  });
  const waitFor = (predicate: (message: Record<string, unknown>) => boolean, timeout = 3_000): Promise<Record<string, unknown>> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolvePromise, reject) => {
      const waiter = { predicate, resolve: resolvePromise };
      waiters.push(waiter);
      setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timed out waiting for message; received ${JSON.stringify(messages)}`));
      }, timeout).unref();
    });
  };
  return { child, messages, waitFor };
}

function send(child: ChildProcessWithoutNullStreams, message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

describe("acpmux daemon integration", () => {
  it("keeps the agent alive, replays offline traffic, and preserves the session ID", async () => {
    const home = await mkdtemp(join(tmpdir(), "acpmux-e2e-"));
    daemons.push({ home, name: "work" });
    const first = start(["--home", home, process.execPath, mockAgent, "--name", "work"]);
    send(first.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    await first.waitFor((message) => message.id === 1);
    send(first.child, { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } });
    const created = await first.waitFor((message) => message.id === 2);
    assert.equal((created.result as Record<string, unknown>).sessionId, "stable-session");
    const statusResult = await execFile(process.execPath, [cli, "--home", home, "status", "work"]);
    const status = JSON.parse(statusResult.stdout) as Record<string, unknown>;
    assert.deepEqual(status.sessions, ["stable-session"]);
    send(first.child, { jsonrpc: "2.0", id: 11, method: "session/prompt", params: { sessionId: "stable-session", prompt: [{ type: "text", text: "delayed" }] } });
    first.child.stdin.end();
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));

    const second = start(["--home", home, "attach", "work"]);
    send(second.child, { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    const initialized = await second.waitFor((message) => message.id === 10);
    assert.equal(((initialized.result as Record<string, unknown>)._meta as Record<string, unknown>).initializeCount, 1);
    send(second.child, { jsonrpc: "2.0", id: 11, method: "session/resume", params: { sessionId: "stable-session", cwd: process.cwd(), mcpServers: [] } });
    await second.waitFor((message) => message.id === 11);
    await second.waitFor((message) => message.method === "session/update" && JSON.stringify(message).includes("offline-output"));
    await second.waitFor((message) => message.id === "agent-permission");

    send(second.child, { jsonrpc: "2.0", id: "agent-permission", result: { outcome: { outcome: "cancelled" } } });
    await second.waitFor((message) => message.method === "session/update" && JSON.stringify(message).includes("permission-response-received"));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    assert.equal(second.messages.filter((message) => message.id === 11).length, 1, "stale response ID must not collide with replacement client");
    send(second.child, { jsonrpc: "2.0", id: 12, method: "session/close", params: { sessionId: "stable-session" } });
    await second.waitFor((message) => message.id === 12);
    await new Promise<void>((resolvePromise, reject) => {
      second.child.once("exit", () => resolvePromise());
      setTimeout(() => reject(new Error("foreground adapter did not exit after final session close")), 3_000).unref();
    });
  });

  it("lists and administratively kills a named daemon", async () => {
    const home = await mkdtemp(join(tmpdir(), "acpmux-admin-"));
    daemons.push({ home, name: "admin" });
    const foreground = start(["--home", home, process.execPath, mockAgent, "--name", "admin"]);
    send(foreground.child, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    await foreground.waitFor((message) => message.id === 1);
    send(foreground.child, { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } });
    await foreground.waitFor((message) => message.id === 2);

    const listed = await execFile(process.execPath, [cli, "--home", home, "list"]);
    assert.match(listed.stdout, /admin/);
    const killed = await execFile(process.execPath, [cli, "--home", home, "kill", "admin"]);
    assert.match(killed.stdout, /Killed admin/);
    await new Promise<void>((resolvePromise, reject) => {
      if (foreground.child.exitCode !== null) return resolvePromise();
      foreground.child.once("exit", () => resolvePromise());
      setTimeout(() => reject(new Error("attached client did not exit after administrative kill")), 3_000).unref();
    });
  });
});
