import {
  idKey,
  isRequest,
  isResponse,
  paramSessionId,
  resultSessionId,
  type JsonRpcMessage,
} from "../acp/json-rpc.js";

const LIFECYCLE_METHODS = new Set(["session/new", "session/load", "session/resume", "session/close"]);

interface PendingLifecycle {
  method: string;
  sessionId?: string;
}

export interface AgentObservation {
  completedMethod?: string;
  successful: boolean;
  shouldShutdown: boolean;
}

export class SessionManager {
  readonly sessions = new Set<string>();
  readonly #pending = new Map<string, PendingLifecycle>();
  #hadSession = false;

  observeClient(message: JsonRpcMessage): void {
    if (!isRequest(message) || !LIFECYCLE_METHODS.has(message.method as string)) return;
    const key = idKey(message.id);
    if (!key) return;
    const sessionId = paramSessionId(message);
    this.#pending.set(key, sessionId ? { method: message.method as string, sessionId } : { method: message.method as string });
  }

  observeAgent(message: JsonRpcMessage): AgentObservation {
    const empty: AgentObservation = { successful: false, shouldShutdown: false };
    if (!isResponse(message)) return empty;
    const key = idKey(message.id);
    if (!key) return empty;
    const pending = this.#pending.get(key);
    if (!pending) return empty;
    this.#pending.delete(key);

    const successful = message.error === undefined;
    if (successful) {
      if (pending.method === "session/new") {
        const sessionId = resultSessionId(message);
        if (sessionId) this.add(sessionId);
      } else if (pending.method === "session/load" || pending.method === "session/resume") {
        if (pending.sessionId) this.add(pending.sessionId);
      } else if (pending.method === "session/close" && pending.sessionId) {
        this.sessions.delete(pending.sessionId);
      }
    }

    return {
      completedMethod: pending.method,
      successful,
      shouldShutdown: successful && pending.method === "session/close" && this.#hadSession && this.sessions.size === 0,
    };
  }

  add(sessionId: string): void {
    this.sessions.add(sessionId);
    this.#hadSession = true;
  }
}
