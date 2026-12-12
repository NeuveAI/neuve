import { tmpdir } from "node:os";
import { join } from "node:path";

/** Fits a 32 MiB file after base64 encoding on the workspace pipe. */
export const MAX_LINE = 64 * 1024 * 1024;
export const neuveSocket = join(tmpdir(), "neuve.sock");
