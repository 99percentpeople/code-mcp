/**
 * Append-only NDJSON audit log. Each tool call records argument metadata and a result summary.
 */
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

export function createAuditor(path: string) {
  let dirReady = false;

  return async function audit(fields: Record<string, unknown>): Promise<void> {
    try {
      if (!dirReady) {
        const dir = dirname(path);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // mkdir mode does not change permissions on an existing directory, so tighten them explicitly.
        await chmod(dir, 0o700);
        dirReady = true;
      }

      // open(mode) only affects new files; also chmod existing logs to avoid leaving historical 0644 files exposed.
      const fh = await open(path, "a", 0o600);
      try {
        await fh.chmod(0o600);
        await fh.appendFile(JSON.stringify({ ts: new Date().toISOString(), source: "code-mcp", ...fields }) + "\n");
      } finally {
        await fh.close();
      }
    } catch (err) {
      console.error("[code-mcp] audit write failed:", err);
    }
  };
}

export type Audit = ReturnType<typeof createAuditor>;
