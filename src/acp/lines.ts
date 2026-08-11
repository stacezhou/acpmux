import type { Readable, Writable } from "node:stream";

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export interface LineConsumer {
  stop(): void;
}

export function consumeLines(
  input: Readable,
  onLine: (line: string) => void,
  onError: (error: Error) => void,
  initial: Buffer<ArrayBufferLike> = Buffer.alloc(0),
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): LineConsumer {
  let buffer: Buffer<ArrayBufferLike> = initial;
  let stopped = false;

  const processBuffer = (): void => {
    while (!stopped) {
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) break;
      let line = buffer.subarray(0, newline);
      buffer = buffer.subarray(newline + 1);
      if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
      if (line.length > 0) onLine(line.toString("utf8"));
    }
    if (buffer.length > maxLineBytes) {
      stop();
      onError(new Error(`ACP line exceeds ${maxLineBytes} bytes`));
    }
  };

  const onData = (chunk: Buffer | string): void => {
    const next = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
    processBuffer();
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    input.off("data", onData);
  };

  input.on("data", onData);
  input.resume();
  processBuffer();
  return { stop };
}

export class OrderedLineWriter {
  #tail: Promise<void> = Promise.resolve();

  constructor(private readonly output: Writable) {}

  write(line: string): Promise<void> {
    const operation = this.#tail.then(async () => {
      if (this.output.destroyed || !this.output.writable) throw new Error("output is closed");
      if (!this.output.write(`${line}\n`, "utf8")) await waitForDrain(this.output);
    });
    this.#tail = operation.catch(() => undefined);
    return operation;
  }
}

function waitForDrain(output: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      output.off("drain", onDrain);
      output.off("close", onClose);
      output.off("error", onError);
    };
    const onDrain = (): void => { cleanup(); resolve(); };
    const onClose = (): void => { cleanup(); reject(new Error("output closed before draining")); };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    output.once("drain", onDrain);
    output.once("close", onClose);
    output.once("error", onError);
  });
}

export async function readFirstLine(
  input: Readable,
  timeoutMs = 5_000,
  maxBytes = 64 * 1024,
): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const timeout = setTimeout(() => finish(new Error("control handshake timed out")), timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timeout);
      input.pause();
      input.off("data", onData);
      input.off("error", onInputError);
      input.off("end", onEnd);
    };
    const finish = (error?: Error, value?: { line: string; rest: Buffer }): void => {
      cleanup();
      if (error) reject(error);
      else resolve(value!);
    };
    const onInputError = (error: Error): void => finish(error);
    const onEnd = (): void => finish(new Error("connection ended before control handshake"));
    const onData = (chunk: Buffer | string): void => {
      const next = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      buffer = buffer.length === 0 ? next : Buffer.concat([buffer, next]);
      if (buffer.length > maxBytes) {
        finish(new Error("control handshake is too large"));
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return;
      let line = buffer.subarray(0, newline);
      if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
      finish(undefined, { line: line.toString("utf8"), rest: buffer.subarray(newline + 1) });
    };

    input.on("data", onData);
    input.once("error", onInputError);
    input.once("end", onEnd);
  });
}
