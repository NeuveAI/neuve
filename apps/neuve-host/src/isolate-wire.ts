import { tmpdir } from "node:os";
import { join } from "node:path";

/** The host buffers one workspace line per VM, at most 64 MiB including a base64-encoded 32 MiB file. */
export const MAX_LINE = 64 * 1024 * 1024;

/**
 * The VM queues requests and sends one at a time. The host admits one outstanding request
 * per VM, with 64 KiB for the command and up to six JSON bytes per UTF-16 code unit of proof.
 * The host's agent pool limits how many commands run across VMs.
 */
export const MAX_COMMAND_BYTES = 64 * 1024;
export const PROOF_TEXT_MAX: typeof import("@neuve/records-schema").PROOF_TEXT_MAX = 1_048_576;
export const MAX_NEUVE_LINE = MAX_COMMAND_BYTES + 6 * PROOF_TEXT_MAX;

/** The command includes its wire envelope. Only proof text has a separate allowance. */
export function commandBytes(neuve: number, request: { argv: string[]; cwd: string; stdin?: string | undefined }) {
	const command = request.stdin === undefined ? request : { ...request, stdin: "" };
	return Buffer.byteLength(JSON.stringify({ neuve, request: command }));
}

export const neuveSocket = join(tmpdir(), "neuve.sock");
