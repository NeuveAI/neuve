import type { Images } from "@ace/channel/images";
import { readThrough } from "@ace/channel/workspace";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

// Matches desktop_inspect screenshots: one result must fit the hosted channel's 2 MB SQLite row.
const MAX_IMAGE = 900_000;
const MAX_FILE = 32_000_000;
const local = new NodeExecutionEnv({ cwd: process.cwd() });
const EDGES = [1600, 1200, 800];
/** Formats every model provider accepts as-is; others are re-encoded. */
const PASSTHROUGH = new Set(["png", "jpeg", "webp", "gif"]);

const megabytes = (size: number) => `${(size / 1_000_000).toFixed(1)} MB`;

/** Reads through the chat's env when there is one, so an image is read where its chat's files are. */
export const images: Images = async (path, context, env = local) => {
	const bytes = await readThrough(env, getOrThrow(await env.canonicalPath(path, context)), context, MAX_FILE);
	const { width, height, format } = await new Bun.Image(bytes).metadata();
	const original = `${format} image, ${width}x${height}`;
	if (PASSTHROUGH.has(format) && bytes.length <= MAX_IMAGE && Math.max(width, height) <= EDGES[0]!) {
		return {
			text: `Read ${original}.`,
			image: { mimeType: `image/${format}`, data: Buffer.from(bytes).toString("base64") },
		};
	}
	for (const edge of EDGES) {
		const image = new Bun.Image(bytes)
			.resize(edge, edge, { fit: "inside", withoutEnlargement: true })
			.webp({ quality: 80 });
		const encoded = await image.bytes();
		if (encoded.length > MAX_IMAGE) continue;
		return {
			text: `Read ${original}, shown downscaled to ${image.width}x${image.height}.`,
			image: { mimeType: "image/webp", data: Buffer.from(encoded).toString("base64") },
		};
	}
	throw new Error(
		`${path} could not be downscaled within the ${megabytes(MAX_IMAGE)} result limit.`,
	);
};
