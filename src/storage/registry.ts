import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type DaemonStatus = "starting" | "running" | "stopping";

export interface DaemonMetadata {
  version: 1;
  name: string;
  pid: number;
  agent: {
    command: string;
    args: string[];
    pid: number;
  };
  sessions: string[];
  clientConnected: boolean;
  createdAt: number;
  status: DaemonStatus;
  socketPath: string;
}

export function validateName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error("name must start with an alphanumeric character and contain at most 64 letters, digits, '.', '_' or '-'");
  }
  return name;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class Registry {
  constructor(readonly root: string) {}

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
  }

  paths(name: string): { directory: string; metadata: string; pid: string; socket: string; log: string } {
    validateName(name);
    const directory = join(this.root, name);
    return {
      directory,
      metadata: join(directory, "metadata.json"),
      pid: join(directory, "pid"),
      socket: join(directory, "socket"),
      log: join(directory, "agent.log"),
    };
  }

  async prepare(name: string): Promise<ReturnType<Registry["paths"]>> {
    await this.initialize();
    const paths = this.paths(name);
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    await chmod(paths.directory, 0o700);
    await this.removeFile(paths.socket);
    return paths;
  }

  async write(metadata: DaemonMetadata): Promise<void> {
    const paths = this.paths(metadata.name);
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    const temporary = `${paths.metadata}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, paths.metadata);
    await writeFile(paths.pid, `${metadata.pid}\n`, { mode: 0o600 });
  }

  async read(name: string): Promise<DaemonMetadata | undefined> {
    const paths = this.paths(name);
    try {
      const parsed: unknown = JSON.parse(await readFile(paths.metadata, "utf8"));
      if (!isMetadata(parsed) || parsed.name !== name) return undefined;
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return undefined;
    }
  }

  async list(): Promise<DaemonMetadata[]> {
    await this.initialize();
    const entries = await readdir(this.root, { withFileTypes: true });
    const metadata = await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => this.read(entry.name)));
    return metadata.filter((item): item is DaemonMetadata => item !== undefined);
  }

  async cleanup(name: string): Promise<void> {
    const paths = this.paths(name);
    await Promise.all([this.removeFile(paths.socket), this.removeFile(paths.metadata), this.removeFile(paths.pid)]);
  }

  async metadataExists(name: string): Promise<boolean> {
    try {
      await access(this.paths(name).metadata, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  private async removeFile(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function isMetadata(value: unknown): value is DaemonMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Partial<DaemonMetadata>;
  return item.version === 1 && typeof item.name === "string" && typeof item.pid === "number" &&
    typeof item.agent === "object" && item.agent !== null && typeof item.agent.command === "string" &&
    Array.isArray(item.agent.args) && typeof item.agent.pid === "number" && Array.isArray(item.sessions) &&
    item.sessions.every((session) => typeof session === "string") && typeof item.clientConnected === "boolean" &&
    typeof item.createdAt === "number" && (item.status === "starting" || item.status === "running" || item.status === "stopping") &&
    typeof item.socketPath === "string";
}
