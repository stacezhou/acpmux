import { closeSync, openSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { consumeLines, OrderedLineWriter, readFirstLine, type LineConsumer } from "../acp/lines.js";
import { idKey, isRequest, isResponse, parseJsonRpc } from "../acp/json-rpc.js";
import { SessionManager } from "../session/session-manager.js";
import { Registry, type DaemonMetadata } from "../storage/registry.js";
import { parseControlRequest, type ControlResponse } from "./control.js";

const REPLAY_METHODS = new Set(["session/new", "session/load", "session/resume"]);
const ADMIN_CLOSE_PREFIX = "__acpmux_close__";
const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface DaemonOptions {
  name: string;
  command: string;
  args: string[];
  root: string;
  cwd: string;
}

interface ActiveClient {
  socket: Socket;
  writer: OrderedLineWriter;
  lines: LineConsumer;
  requestIds: Set<string>;
  ready: boolean;
  generation: number;
}

interface ClientRequestCorrelation {
  originalId: unknown;
  generation: number;
}

export class AcpMuxDaemon {
  readonly #registry: Registry;
  readonly #sessions = new SessionManager();
  readonly #buffer: string[] = [];
  readonly #createdAt = Date.now();
  readonly #maxBufferBytes: number;
  #bufferBytes = 0;
  #agent: ChildProcess | undefined;
  #agentWriter: OrderedLineWriter | undefined;
  #agentLines: LineConsumer | undefined;
  #server: Server | undefined;
  #client: ActiveClient | undefined;
  #generation = 0;
  #status: DaemonMetadata["status"] = "starting";
  #stopping = false;
  #persistTail: Promise<void> = Promise.resolve();
  #initializeRequests = new Set<string>();
  #initializeTemplate: Record<string, unknown> | undefined;
  #clientRequestCounter = 0;
  #clientRequests = new Map<string, ClientRequestCorrelation>();

  constructor(readonly options: DaemonOptions) {
    this.#registry = new Registry(options.root);
    this.#maxBufferBytes = readMaxBufferBytes();
  }

  async start(): Promise<void> {
    const paths = await this.#registry.prepare(this.options.name);
    const logFd = openSync(paths.log, "a", 0o600);
    try {
      this.#agent = spawn(this.options.command, this.options.args, {
        cwd: this.options.cwd,
        env: process.env,
        detached: true,
        stdio: ["pipe", "pipe", logFd],
      });
    } finally {
      closeSync(logFd);
    }
    try {
      if (!this.#agent.stdin || !this.#agent.stdout) throw new Error("failed to open agent stdio");
      await new Promise<void>((resolve, reject) => {
        this.#agent!.once("spawn", resolve);
        this.#agent!.once("error", reject);
      });
      this.#agentWriter = new OrderedLineWriter(this.#agent.stdin);
      this.#agentLines = consumeLines(
        this.#agent.stdout,
        (line) => this.onAgentLine(line),
        (error) => this.fail(error),
      );
      this.#agent.removeAllListeners("error");
      this.#agent.once("error", (error) => this.fail(error));
      this.#agent.once("exit", () => {
        if (!this.#stopping) void this.shutdown(false);
      });

      this.#server = createServer((socket) => void this.handleConnection(socket));
      this.#server.on("error", (error) => this.fail(error));
      await new Promise<void>((resolve, reject) => {
        this.#server!.once("error", reject);
        this.#server!.listen(paths.socket, () => {
          this.#server!.off("error", reject);
          resolve();
        });
      });
      await chmod(paths.socket, 0o600);
      this.#status = "running";
      await this.persist();
    } catch (error) {
      await this.shutdown(false).catch(() => undefined);
      throw error;
    }
  }

  private async handleConnection(socket: Socket): Promise<void> {
    socket.setNoDelay(true);
    try {
      const { line, rest } = await readFirstLine(socket);
      const request = parseControlRequest(line);
      if (!request) {
        this.sendControl(socket, { acpmux: 1, ok: false, error: "invalid control handshake" });
        socket.end();
        return;
      }
      if (request.command === "attach") {
        this.attachClient(socket, rest);
      } else if (request.command === "status") {
        this.sendControl(socket, {
          acpmux: 1,
          ok: true,
          command: "status",
          metadata: this.metadata(),
          bufferedMessages: this.#buffer.length,
        });
        socket.end();
      } else {
        this.sendControl(socket, { acpmux: 1, ok: true, command: "kill" });
        socket.end();
        setImmediate(() => void this.shutdown(true));
      }
    } catch (error) {
      if (!socket.destroyed) {
        this.sendControl(socket, { acpmux: 1, ok: false, error: (error as Error).message });
        socket.end();
      }
    }
  }

  private attachClient(socket: Socket, rest: Buffer): void {
    this.detachClient();
    const generation = ++this.#generation;
    const client: ActiveClient = {
      socket,
      writer: new OrderedLineWriter(socket),
      lines: undefined as unknown as LineConsumer,
      requestIds: new Set(),
      ready: false,
      generation,
    };
    client.lines = consumeLines(
      socket,
      (line) => this.onClientLine(client, line),
      () => socket.destroy(),
      rest,
    );
    socket.once("close", () => {
      if (this.#client?.generation === generation) {
        client.lines.stop();
        this.#client = undefined;
        void this.persist();
      }
    });
    this.#client = client;
    this.sendControl(socket, { acpmux: 1, ok: true, command: "attach" });
    void this.persist();
  }

  private detachClient(): void {
    const client = this.#client;
    if (!client) return;
    this.#client = undefined;
    client.lines.stop();
    client.socket.destroy();
  }

  private onClientLine(client: ActiveClient, line: string): void {
    if (this.#client?.generation !== client.generation || this.#stopping) return;
    const message = parseJsonRpc(line);
    let outboundLine = line;
    if (message) {
      if (isRequest(message) && message.method === "initialize" && this.#initializeTemplate) {
        const response = { ...this.#initializeTemplate, id: message.id };
        void client.writer.write(JSON.stringify(response)).catch(() => client.socket.destroy());
        if (this.#sessions.sessions.size === 0) {
          client.ready = true;
          void this.replay(client);
        }
        return;
      }
      if (isRequest(message)) {
        const internalId = `__acpmux_client__${client.generation}_${this.#clientRequestCounter++}`;
        const outboundMessage = { ...message, id: internalId };
        outboundLine = JSON.stringify(outboundMessage);
        this.#sessions.observeClient(outboundMessage);
        const key = idKey(internalId);
        if (key) {
          client.requestIds.add(key);
          this.#clientRequests.set(key, { originalId: message.id, generation: client.generation });
          if (message.method === "initialize") this.#initializeRequests.add(key);
        }
      }
    }
    void this.#agentWriter?.write(outboundLine).catch((error: unknown) => this.fail(error as Error));
  }

  private onAgentLine(line: string): void {
    if (this.#stopping) return;
    const message = parseJsonRpc(line);
    const observation = message ? this.#sessions.observeAgent(message) : { successful: false, shouldShutdown: false };
    const key = message ? idKey(message.id) : undefined;
    if (key?.startsWith(`s:${ADMIN_CLOSE_PREFIX}`)) return;
    const correlation = key ? this.#clientRequests.get(key) : undefined;
    let outwardLine = line;
    if (correlation && message) {
      this.#clientRequests.delete(key!);
      outwardLine = JSON.stringify({ ...message, id: correlation.originalId });
    }
    const completedInitialize = Boolean(key && this.#initializeRequests.delete(key));
    if (completedInitialize && message) {
      const template: Record<string, unknown> = { jsonrpc: message.jsonrpc ?? "2.0" };
      if (message.error !== undefined) template.error = message.error;
      else template.result = message.result;
      this.#initializeTemplate = template;
    }

    const client = this.#client;
    if (correlation && (!client || correlation.generation !== client.generation)) {
      if (observation.completedMethod) void this.persist();
      if (observation.shouldShutdown) setTimeout(() => void this.shutdown(false), 25);
      return;
    }
    const isCurrentResponse = Boolean(
      client && key && correlation && correlation.generation === client.generation &&
      isResponse(message ?? {}) && client.requestIds.has(key),
    );
    if (client && (client.ready || isCurrentResponse)) {
      void client.writer.write(outwardLine).catch(() => client.socket.destroy());
      if (isCurrentResponse && key) client.requestIds.delete(key);
      if (isCurrentResponse && completedInitialize && this.#sessions.sessions.size === 0) {
        client.ready = true;
        void this.replay(client);
      }
      if (
        isCurrentResponse &&
        observation.successful &&
        observation.completedMethod &&
        REPLAY_METHODS.has(observation.completedMethod)
      ) {
        client.ready = true;
        void this.replay(client);
      }
    } else {
      this.enqueue(outwardLine);
    }

    if (observation.completedMethod) void this.persist();
    if (observation.shouldShutdown) setTimeout(() => void this.shutdown(false), 25);
  }

  private async replay(client: ActiveClient): Promise<void> {
    while (this.#client?.generation === client.generation && client.ready && this.#buffer.length > 0) {
      const line = this.#buffer.shift();
      if (line === undefined) break;
      this.#bufferBytes -= Buffer.byteLength(line, "utf8") + 1;
      try {
        await client.writer.write(line);
      } catch {
        this.#buffer.unshift(line);
        this.#bufferBytes += Buffer.byteLength(line, "utf8") + 1;
        client.socket.destroy();
        return;
      }
    }
  }

  async shutdown(graceful: boolean): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    this.#status = "stopping";
    await this.persist().catch(() => undefined);

    if (graceful && this.#agentWriter) {
      let counter = 0;
      for (const sessionId of this.#sessions.sessions) {
        const request = JSON.stringify({
          jsonrpc: "2.0",
          id: `${ADMIN_CLOSE_PREFIX}${counter++}`,
          method: "session/close",
          params: { sessionId },
        });
        await this.#agentWriter.write(request).catch(() => undefined);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    this.detachClient();
    this.#agentLines?.stop();
    await new Promise<void>((resolve) => {
      if (!this.#server?.listening) return resolve();
      this.#server.close(() => resolve());
      setTimeout(resolve, 250).unref();
    });
    this.terminateAgent();
    await this.#registry.cleanup(this.options.name).catch(() => undefined);
  }

  private terminateAgent(): void {
    const agent = this.#agent;
    if (!agent?.pid || agent.exitCode !== null || agent.signalCode !== null) return;
    try { agent.kill("SIGTERM"); } catch { return; }
    const timer = setTimeout(() => {
      if (agent.exitCode === null && agent.signalCode === null) {
        try { agent.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }, 1_000);
    timer.unref();
  }

  private enqueue(line: string): void {
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    if (this.#bufferBytes + bytes > this.#maxBufferBytes) {
      this.fail(new Error(`offline ACP buffer exceeded ${this.#maxBufferBytes} bytes`));
      return;
    }
    this.#buffer.push(line);
    this.#bufferBytes += bytes;
  }

  private metadata(): DaemonMetadata {
    return {
      version: 1,
      name: this.options.name,
      pid: process.pid,
      agent: {
        command: this.options.command,
        args: [...this.options.args],
        pid: this.#agent?.pid ?? -1,
      },
      sessions: [...this.#sessions.sessions],
      clientConnected: this.#client !== undefined,
      createdAt: this.#createdAt,
      status: this.#status,
      socketPath: this.#registry.paths(this.options.name).socket,
    };
  }

  private persist(): Promise<void> {
    const metadata = this.metadata();
    const operation = this.#persistTail.then(() => this.#registry.write(metadata));
    this.#persistTail = operation.catch(() => undefined);
    return operation;
  }

  private sendControl(socket: Socket, response: ControlResponse): void {
    socket.write(`${JSON.stringify(response)}\n`);
  }

  private fail(error: Error): void {
    process.stderr.write(`acpmux daemon ${this.options.name}: ${error.message}\n`);
    void this.shutdown(false);
  }
}

export async function runDaemon(options: DaemonOptions): Promise<void> {
  const daemon = new AcpMuxDaemon(options);
  const stop = (): void => { void daemon.shutdown(true); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("SIGHUP", stop);
  await daemon.start();
}

function readMaxBufferBytes(): number {
  const raw = process.env.ACPMUX_MAX_BUFFER_BYTES;
  if (!raw) return DEFAULT_MAX_BUFFER_BYTES;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1_024 ? value : DEFAULT_MAX_BUFFER_BYTES;
}
