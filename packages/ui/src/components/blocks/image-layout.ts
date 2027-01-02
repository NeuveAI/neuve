const DEFAULT_W = 400;
const DEFAULT_H = 250;
const GRID_GAP = 8;
const GRID_W = 520;
/** A picture's edge, drawn outside it. */
const RING = "0 0 0 1px color-mix(in srgb, var(--foreground) 16%, transparent)";

type Picture = {
	src: string;
	width: number;
	height: number;
	alt?: string;
};

type Item = {
	key: string;
	image: Picture;
	index: number;
};

function height(count: number, width: number) {
	if (!count) return 0;
	let rows = Math.ceil(count / 2);
	return rows * cell(width) + (rows - 1) * GRID_GAP;
}

function cell(width: number) {
	return Math.max(0, Math.round(((Math.min(width, GRID_W) - GRID_GAP) / 2) * (DEFAULT_H / DEFAULT_W)));
}

function keys(images: Picture[]) {
	let seen = new Map<string, number>();
	let items: Item[] = [];
	for (let i = 0; i < images.length; i++) {
		let image = images[i]!;
		let base = `${image.src}\0${image.width}\0${image.height}\0${image.alt || ""}`;
		let count = seen.get(base) || 0;
		seen.set(base, count + 1);
		items.push({ key: count ? `${base}\0${count}` : base, image, index: i });
	}
	return items;
}

export { cell, DEFAULT_H, DEFAULT_W, GRID_GAP, GRID_W, height, type Item, keys, type Picture, RING };
