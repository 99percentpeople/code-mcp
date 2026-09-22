import type { SshConfig } from "../config.ts";
import { detectRemoteAdapter, type RemoteAdapter } from "./adapter.ts";
import { OpenSshClient, validateSshTarget } from "./transport.ts";

interface SessionEntry {
  target: string;
  client: OpenSshClient;
  adapterPromise: Promise<RemoteAdapter>;
  activeCalls: number;
  lastUsed: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  configSignature: string;
}

export interface RemoteLease {
  adapter: RemoteAdapter;
  release(): void;
}

function configSignature(config: SshConfig): string {
  return JSON.stringify({
    connectTimeoutSeconds: config.connectTimeoutSeconds,
    configFile: config.configFile ?? null,
  });
}

export class SshSessionManager {
  private readonly sessions = new Map<string, SessionEntry>();
  private disposed = false;

  private clearIdleTimer(entry: SessionEntry): void {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private async disposeEntry(entry: SessionEntry): Promise<void> {
    this.clearIdleTimer(entry);
    if (this.sessions.get(entry.target) === entry) this.sessions.delete(entry.target);
    await entry.client.dispose().catch(() => undefined);
  }

  private async evictIfNeeded(config: SshConfig): Promise<void> {
    while (this.sessions.size >= config.maxSessions) {
      const idle = [...this.sessions.values()]
        .filter((entry) => entry.activeCalls === 0)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) {
        throw new Error(`SSH session limit reached (${config.maxSessions}); all cached sessions are active`);
      }
      await this.disposeEntry(idle);
    }
  }

  private createEntry(target: string, config: SshConfig): SessionEntry {
    const client = new OpenSshClient(target, config);
    const entry: SessionEntry = {
      target,
      client,
      adapterPromise: detectRemoteAdapter(client),
      activeCalls: 0,
      lastUsed: Date.now(),
      configSignature: configSignature(config),
    };
    this.sessions.set(target, entry);
    return entry;
  }

  async acquire(rawTarget: string, config: SshConfig): Promise<RemoteLease> {
    if (this.disposed) throw new Error("SSH session manager is closed");
    const target = validateSshTarget(rawTarget);
    const signature = configSignature(config);
    let entry = this.sessions.get(target);

    if (entry && entry.configSignature !== signature && entry.activeCalls === 0) {
      await this.disposeEntry(entry);
      entry = undefined;
    }
    if (!entry) {
      await this.evictIfNeeded(config);
      entry = this.createEntry(target, config);
    }

    this.clearIdleTimer(entry);
    entry.activeCalls += 1;
    entry.lastUsed = Date.now();

    let adapter: RemoteAdapter;
    try {
      adapter = await entry.adapterPromise;
    } catch (error) {
      entry.activeCalls = Math.max(0, entry.activeCalls - 1);
      await this.disposeEntry(entry);
      throw error;
    }

    let released = false;
    return {
      adapter,
      release: () => {
        if (released) return;
        released = true;
        entry!.activeCalls = Math.max(0, entry!.activeCalls - 1);
        entry!.lastUsed = Date.now();
        if (entry!.activeCalls !== 0 || this.disposed) return;
        const expected = entry!;
        expected.idleTimer = setTimeout(() => {
          if (
            this.sessions.get(expected.target) === expected
            && expected.activeCalls === 0
          ) {
            void this.disposeEntry(expected);
          }
        }, config.idleTimeoutSeconds * 1_000);
        expected.idleTimer.unref?.();
      },
    };
  }

  async disposeAll(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(entries.map(async (entry) => {
      this.clearIdleTimer(entry);
      await entry.client.dispose().catch(() => undefined);
    }));
  }

  snapshot(): Array<{ target: string; activeCalls: number; idleMs: number }> {
    const now = Date.now();
    return [...this.sessions.values()].map((entry) => ({
      target: entry.target,
      activeCalls: entry.activeCalls,
      idleMs: Math.max(0, now - entry.lastUsed),
    }));
  }
}

export const sshSessions = new SshSessionManager();
