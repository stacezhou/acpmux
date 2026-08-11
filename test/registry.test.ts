import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Registry, validateName, type DaemonMetadata } from "../src/storage/registry.js";

describe("Registry", () => {
  it("rejects path traversal names", () => {
    assert.throws(() => validateName("../escape"));
    assert.throws(() => validateName(".hidden"));
    assert.equal(validateName("work-1.dev"), "work-1.dev");
  });

  it("writes private metadata atomically", async () => {
    const root = await mkdtemp(join(tmpdir(), "acpmux-registry-"));
    const registry = new Registry(root);
    const paths = await registry.prepare("work");
    const metadata: DaemonMetadata = {
      version: 1,
      name: "work",
      pid: process.pid,
      agent: { command: "mock", args: [], pid: process.pid },
      sessions: ["s1"],
      clientConnected: false,
      createdAt: Date.now(),
      status: "running",
      socketPath: paths.socket,
    };
    await registry.write(metadata);
    assert.deepEqual(await registry.read("work"), metadata);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(paths.metadata)).mode & 0o777, 0o600);
    assert.equal((await readFile(paths.pid, "utf8")).trim(), String(process.pid));
  });
});
