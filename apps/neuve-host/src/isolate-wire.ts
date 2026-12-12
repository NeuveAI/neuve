import { tmpdir } from "node:os";
import { join } from "node:path";

/** The host buffers one workspace line per VM, at most 64 MiB including a base64-encoded 32 MiB file. */
export const MAX_LINE = 64 * 1024 * 1024;
export const neuveSocket = join(tmpdir(), "neuve.sock");
