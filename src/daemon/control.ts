import type { DaemonMetadata } from "../storage/registry.js";

export type ControlRequest =
  | { acpmux: 1; command: "attach" }
  | { acpmux: 1; command: "status" }
  | { acpmux: 1; command: "kill" };

export type ControlResponse =
  | { acpmux: 1; ok: true; command: "attach" }
  | { acpmux: 1; ok: true; command: "status"; metadata: DaemonMetadata; bufferedMessages: number }
  | { acpmux: 1; ok: true; command: "kill" }
  | { acpmux: 1; ok: false; error: string };

export function parseControlRequest(line: string): ControlRequest | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const item = value as Record<string, unknown>;
    if (item.acpmux !== 1) return undefined;
    if (item.command !== "attach" && item.command !== "status" && item.command !== "kill") return undefined;
    return { acpmux: 1, command: item.command };
  } catch {
    return undefined;
  }
}
