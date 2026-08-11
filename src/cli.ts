#!/usr/bin/env node
import { homedir } from "node:os";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { attach, control, waitForDaemon } from "./client/adapter.js";
import { runDaemon } from "./daemon/daemon.js";
import { isProcessAlive, Registry, validateName, type DaemonMetadata } from "./storage/registry.js";

const VERSION = "0.1.0";

interface GlobalOptions {
  root: string;
  rest: string[];
}

async function main(argv: string[]): Promise<void> {
  const { root, rest } = extractHome(argv);
  const registry = new Registry(root);
  const command = rest[0];

  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(help());
    return;
  }
  if (command === "--version" || command === "-V" || command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (command === "__daemon") {
    const parsed = parseDaemonArgs(rest.slice(1));
    await runDaemon({ ...parsed, root, cwd: process.cwd() });
    return;
  }
  if (command === "list") {
    await listDaemons(registry);
    return;
  }
  if (command === "status") {
    await printStatus(registry, requiredName(rest[1]));
    return;
  }
  if (command === "kill") {
    await killDaemon(registry, requiredName(rest[1]));
    return;
  }
  if (command === "attach") {
    const name = requiredName(rest[1]);
    const metadata = await liveMetadata(registry, name);
    await attach(metadata.socketPath);
    return;
  }

  const launch = parseLaunchArgs(rest);
  await launchOrAttach(registry, root, launch.name, launch.agent);
}

function extractHome(argv: string[]): GlobalOptions {
  const rest: string[] = [];
  let root = process.env.ACPMUX_HOME ? resolve(process.env.ACPMUX_HOME) : resolve(homedir(), ".acpmux");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--home") {
      const value = argv[++index];
      if (!value) throw new Error("--home requires a directory");
      root = resolve(value);
    } else if (arg.startsWith("--home=")) {
      root = resolve(arg.slice("--home=".length));
    } else {
      rest.push(arg);
    }
  }
  return { root, rest };
}

function parseLaunchArgs(args: string[]): { name: string; agent: string[] } {
  let name: string | undefined;
  const agent: string[] = [];
  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (literal) {
      agent.push(arg);
    } else if (arg === "--") {
      literal = true;
    } else if (arg === "--name") {
      name = args[++index];
      if (!name) throw new Error("--name requires a value");
    } else if (arg.startsWith("--name=")) {
      name = arg.slice("--name=".length);
    } else {
      agent.push(arg);
    }
  }
  if (!name) throw new Error("launch requires --name <name>");
  validateName(name);
  if (agent.length === 0) throw new Error("launch requires an agent command");
  return { name, agent };
}

function parseDaemonArgs(args: string[]): { name: string; command: string; args: string[] } {
  const delimiter = args.indexOf("--");
  if (delimiter < 0) throw new Error("internal daemon invocation is missing '--'");
  const options = args.slice(0, delimiter);
  const agent = args.slice(delimiter + 1);
  const nameIndex = options.indexOf("--name");
  if (nameIndex < 0 || !options[nameIndex + 1]) throw new Error("internal daemon invocation is missing --name");
  const name = validateName(options[nameIndex + 1]!);
  const command = agent[0];
  if (!command) throw new Error("internal daemon invocation is missing agent command");
  return { name, command, args: agent.slice(1) };
}

async function launchOrAttach(registry: Registry, root: string, name: string, agent: string[]): Promise<void> {
  let metadata = await registry.read(name);
  if (metadata && !isProcessAlive(metadata.pid)) {
    await registry.cleanup(name);
    metadata = undefined;
  }
  if (metadata) {
    try {
      const response = await control(metadata.socketPath, "status");
      if (response.command === "status") {
        await attach(metadata.socketPath);
        return;
      }
    } catch {
      await registry.cleanup(name);
    }
  }

  const executable = process.argv[1];
  if (!executable) throw new Error("cannot determine acpmux executable path");
  const child = spawn(process.execPath, [executable, "--home", root, "__daemon", "--name", name, "--", ...agent], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  metadata = await waitForDaemon(registry, name);
  await attach(metadata.socketPath);
}

async function liveMetadata(registry: Registry, name: string): Promise<DaemonMetadata> {
  const metadata = await registry.read(name);
  if (!metadata || !isProcessAlive(metadata.pid)) {
    if (metadata) await registry.cleanup(name);
    throw new Error(`daemon '${name}' is not running`);
  }
  try {
    const response = await control(metadata.socketPath, "status");
    if (response.command !== "status") throw new Error("unexpected control response");
    return response.metadata;
  } catch (error) {
    await registry.cleanup(name);
    throw new Error(`daemon '${name}' is not reachable: ${(error as Error).message}`);
  }
}

async function listDaemons(registry: Registry): Promise<void> {
  const all = await registry.list();
  const live: DaemonMetadata[] = [];
  for (const metadata of all) {
    try {
      live.push(await liveMetadata(registry, metadata.name));
    } catch {
      // Stale entries are removed by liveMetadata.
    }
  }
  if (live.length === 0) {
    process.stdout.write("No acpmux daemons.\n");
    return;
  }
  process.stdout.write("NAME\tPID\tAGENT\tSESSIONS\tCLIENT\tSTATUS\n");
  for (const item of live) {
    process.stdout.write(`${item.name}\t${item.pid}\t${item.agent.command}\t${item.sessions.length}\t${item.clientConnected ? "connected" : "waiting"}\t${item.status}\n`);
  }
}

async function printStatus(registry: Registry, name: string): Promise<void> {
  const metadata = await liveMetadata(registry, name);
  const uptimeSeconds = Math.max(0, Math.floor((Date.now() - metadata.createdAt) / 1_000));
  process.stdout.write(`${JSON.stringify({ ...metadata, uptimeSeconds }, null, 2)}\n`);
}

async function killDaemon(registry: Registry, name: string): Promise<void> {
  const metadata = await liveMetadata(registry, name);
  await control(metadata.socketPath, "kill");
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && isProcessAlive(metadata.pid)) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  if (isProcessAlive(metadata.pid)) throw new Error(`daemon '${name}' did not stop`);
  process.stdout.write(`Killed ${name}.\n`);
}

function requiredName(value: string | undefined): string {
  if (!value) throw new Error("daemon name is required");
  return validateName(value);
}

function help(): string {
  return `acpmux ${VERSION} — persistent ACP session multiplexer

Usage:
  acpmux <agent> [agent args...] --name <name>
  acpmux --name <name> -- <agent> [agent args...]
  acpmux attach <name>
  acpmux list
  acpmux status <name>
  acpmux kill <name>

Options:
  --home <directory>  Registry directory (default: $ACPMUX_HOME or ~/.acpmux)
  --name <name>       Stable daemon name
  -h, --help          Show help
  -V, --version       Show version
`;
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`acpmux: ${(error as Error).message}\n`);
  process.exitCode = 1;
});
