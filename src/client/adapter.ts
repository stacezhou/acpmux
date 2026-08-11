import { connect, type Socket } from "node:net";
import { once } from "node:events";
import { readFirstLine } from "../acp/lines.js";
import type { ControlResponse } from "../daemon/control.js";
import { Registry, isProcessAlive, type DaemonMetadata } from "../storage/registry.js";

export function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

export async function control(
  socketPath: string,
  command: "status" | "kill",
): Promise<Extract<ControlResponse, { ok: true }>> {
  const socket = await connectSocket(socketPath);
  socket.write(`${JSON.stringify({ acpmux: 1, command })}\n`);
  const { line } = await readFirstLine(socket);
  socket.end();
  const response = parseControlResponse(line);
  if (!response.ok) throw new Error(response.error);
  return response;
}

export async function attach(socketPath: string): Promise<void> {
  const socket = await connectSocket(socketPath);
  socket.write(`${JSON.stringify({ acpmux: 1, command: "attach" })}\n`);
  const { line, rest } = await readFirstLine(socket);
  const response = parseControlResponse(line);
  if (!response.ok) {
    socket.destroy();
    throw new Error(response.error);
  }
  if (response.command !== "attach") {
    socket.destroy();
    throw new Error("unexpected control response");
  }
  if (rest.length > 0) socket.unshift(rest);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  process.stdin.resume();
  await once(socket, "close");
}

export async function waitForDaemon(registry: Registry, name: string, timeoutMs = 5_000): Promise<DaemonMetadata> {
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | undefined;
  while (Date.now() < deadline) {
    const metadata = await registry.read(name);
    if (metadata && isProcessAlive(metadata.pid)) {
      try {
        const response = await control(metadata.socketPath, "status");
        if (response.command === "status") return response.metadata;
      } catch (error) {
        lastError = error as Error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`daemon '${name}' did not become ready${lastError ? `: ${lastError.message}` : ""}`);
}

function parseControlResponse(line: string): ControlResponse {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid control response");
  const item = value as Record<string, unknown>;
  if (item.acpmux !== 1 || typeof item.ok !== "boolean") throw new Error("invalid control response");
  return value as ControlResponse;
}
