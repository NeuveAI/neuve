import { isUtf8 } from "node:buffer";
import { basename } from "node:path";

import { ChatFileRequestSchema, ChatFileSchema, ToolImageRequestSchema, ToolImageSchema } from "@ace/channel/parse";
import type { Request as ChannelRequest } from "@ace/channel";
import { active, type HostedSession } from "./hosted-access";

/** Whether the host serves this path from a chat: a tool's image or a file the chat linked. */
export function isChatAssetPath(pathname: string): boolean {
	return /^\/(?:files|images)(?:\/|$)/.test(pathname);
}

const TEXT = "text/plain; charset=utf-8";
const BINARY = "application/octet-stream";
const fileErrors = { 403: "Forbidden", 404: "File not found", 410: "File is gone", 413: "File is too large" };

async function fileType(bytes: Uint8Array): Promise<string> {
	const image = await new Bun.Image(bytes).metadata().catch(() => undefined);
	const mime = ToolImageSchema.shape.mimeType.safeParse(`image/${image?.format}`);
	if (mime.success) return mime.data;
	if (image) return BINARY;
	return isUtf8(bytes) && !bytes.includes(0) ? TEXT : BINARY;
}

function attachment(path: string) {
	const name = basename(path);
	const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
	const encoded = encodeURIComponent(name).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** A slow reader must not retain an entire download after sign-out. */
function content(data: Uint8Array<ArrayBuffer> | string, session?: HostedSession) {
	if (!session) return typeof data === "string" ? Uint8Array.fromBase64(data) : data;
	const { revoked } = session.principal;
	let offset = 0;
	let abort: () => Promise<void>;
	const detach = () => revoked.removeEventListener("abort", abort);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			// Stop producing bytes immediately. Let queued writes drain for 50 ms before
			// Bun resets the socket, or macOS can lose the reset and leave fetch waiting.
			let stopping: Promise<void> | undefined;
			abort = () => stopping ??= Bun.sleep(50).then(() => controller.error(new DOMException("The session ended.", "AbortError")));
			revoked.addEventListener("abort", abort, { once: true });
		},
		pull(controller) {
			if (!active(session)) {
				detach();
				return abort();
			}
			// A single 64 KiB pull bounds queued bytes and keeps base64 groups intact.
			const end = Math.min(offset + 64 * 1024, data.length);
			controller.enqueue(typeof data === "string"
				? Uint8Array.fromBase64(data.slice(offset, end))
				: data.subarray(offset, end));
			offset = end;
			if (offset === data.length) {
				detach();
				controller.close();
			}
		},
		cancel: detach,
	}, { highWaterMark: 0 });
}

/**
 * Serves a chat's tool image or linked file, read by its channel, sandboxed and never sniffed. A file
 * is shown as text or as one of the image types when it is one, and is otherwise downloaded.
 */
export async function chatAssetResponse(
	http: Request,
	pathname: string,
	read: (channel: string, request: Extract<ChannelRequest, { op: "tool-image" | "chat-file" }>) => Promise<unknown>,
	corsOrigin?: string,
	session?: HostedSession,
): Promise<Response> {
	const headers = {
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy": "default-src 'none'; sandbox",
		"Cross-Origin-Resource-Policy": "same-origin",
		Vary: "Cookie, Authorization, Sec-WebSocket-Protocol, Origin",
		...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin } : {}),
	};
	const fileHeaders = { ...headers, "Cache-Control": "no-store" };
	const fileRoute = pathname === "/files" || pathname.startsWith("/files/");
	const refusal = (status: 404 | 405) => new Response(null, fileRoute ? { status, headers: fileHeaders } : { status });
	if (http.method !== "GET" || http.headers.has("upgrade")) return refusal(405);
	try {
		const imagePath = /^\/images\/([0-9a-f]{16})\/(\d+)\/([^/]+)\/(\d+)$/.exec(pathname);
		if (imagePath) {
			const [, channel, chat, call, index] = imagePath;
			const request = ToolImageRequestSchema.parse({
				op: "tool-image", chat: Number(chat), call: decodeURIComponent(call), index: Number(index),
			});
			const image = ToolImageSchema.safeParse(await read(channel, request));
			if (!image.success) return new Response(null, { status: 415 });
			return new Response(content(image.data.data, session), {
				headers: { ...headers, "Content-Type": image.data.mimeType, "Cache-Control": "private, max-age=31536000, immutable" },
			});
		}
		const filePath = /^\/files\/([0-9a-f]{16})\/(\d+)\/([^/]+)$/.exec(pathname);
		if (filePath) {
			const [, channel, chat, path] = filePath;
			const request = ChatFileRequestSchema.parse({ op: "chat-file", chat: Number(chat), path: decodeURIComponent(path) });
			const file = ChatFileSchema.parse(await read(channel, request));
			if (file.status !== 200) return new Response(fileErrors[file.status], { status: file.status, headers: fileHeaders });
			const bytes = Uint8Array.fromBase64(file.data);
			const type = await fileType(bytes);
			return new Response(content(bytes, session), { headers: {
				...fileHeaders, "Content-Type": type,
				...(type === BINARY ? { "Content-Disposition": attachment(request.path) } : {}),
			} });
		}
	} catch {
		return refusal(404);
	}
	return refusal(404);
}
