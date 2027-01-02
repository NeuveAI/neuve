import type { Block } from "../../lib/block";

import { DEFAULT_H, DEFAULT_W, GRID_W, height, keys, type Picture } from "./image-layout";
import { ImageGrid, ImageView } from "./image-view";

const PICTURE_PAD = [6, 5] as const;

/** Image block with known dimensions. Scales to fit width while preserving aspect ratio. */
function image(
	src: string,
	w: number,
	h: number,
	alt = "",
	fit: "cover" | "contain" = "cover",
	cors = false,
): Block {
	if (!w || !h) {
		w = DEFAULT_W;
		h = DEFAULT_H;
	}
	return {
		pad: PICTURE_PAD,
		measure(width) {
			let scale = Math.min(1, width / w);
			return { height: Math.round(h * scale), fit: Math.round(w * scale) };
		},
		render(width) {
			return <ImageView src={src} w={w} h={h} alt={alt} width={width} fit={fit} cors={cors} />;
		},
	};
}

/** An image a step returned. One on another origin is the host's, which allows this page to read it (CORS). */
function stepImage(src: string, step: string): Block {
	return image(src, 0, 0, `Image returned by ${step}`, "contain", /^https?:\/\//.test(src));
}

function grid(images: Picture[]): Block {
	let items = keys(images);

	return {
		pad: PICTURE_PAD,
		measure(width) {
			return { height: height(images.length, width), fit: Math.min(width, GRID_W) };
		},
		render(width) {
			return (
				<ImageGrid
					count={images.length}
					height={height(images.length, width)}
					items={items}
					width={width}
				/>
			);
		},
	};
}

export { grid, image, stepImage };
