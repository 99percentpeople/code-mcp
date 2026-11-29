import { z } from "zod";
import type { Config } from "./config.ts";

export const readInputSchema = {
  target: z.string().optional().describe("Optional SSH target or Host alias from OpenSSH config"),
  path: z.string().describe("Path to the file to read (local or native remote path)"),
  offset: z.coerce.number().optional().describe("Line number to start reading from (1-indexed)"),
  limit: z.coerce.number().optional().describe("Maximum number of lines to read"),
};

export const readOutputSchema = {
  text: z.string().optional(),
  mimeType: z.string().optional(),
};

export function readDescription(cfg: Config): string {
  return `Read the contents of a local file or a file on an SSH target. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${cfg.limits.maxLines} lines or ${cfg.limits.maxBytes / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`;
}
