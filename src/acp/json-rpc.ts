export type JsonRpcId = string | number | null;

export interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

export function parseJsonRpc(line: string): JsonRpcMessage | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return undefined;
    }
    return value as JsonRpcMessage;
  } catch {
    return undefined;
  }
}

export function hasRequestId(message: JsonRpcMessage): boolean {
  return typeof message.id === "string" || typeof message.id === "number" || message.id === null;
}

export function isRequest(message: JsonRpcMessage): boolean {
  return typeof message.method === "string" && hasRequestId(message);
}

export function isResponse(message: JsonRpcMessage): boolean {
  return typeof message.method !== "string" && hasRequestId(message);
}

export function idKey(id: unknown): string | undefined {
  if (typeof id === "string") return `s:${id}`;
  if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
  if (id === null) return "null";
  return undefined;
}

export function paramSessionId(message: JsonRpcMessage): string | undefined {
  if (typeof message.params !== "object" || message.params === null || Array.isArray(message.params)) {
    return undefined;
  }
  const value = (message.params as Record<string, unknown>).sessionId;
  return typeof value === "string" ? value : undefined;
}

export function resultSessionId(message: JsonRpcMessage): string | undefined {
  if (typeof message.result !== "object" || message.result === null || Array.isArray(message.result)) {
    return undefined;
  }
  const value = (message.result as Record<string, unknown>).sessionId;
  return typeof value === "string" ? value : undefined;
}
