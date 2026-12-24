/**
 * Reads tokens as the colours `at` draws them. A token's own value can be a `light-dark()` pair or
 * a mix, which only the element that paints with it settles; `color` gives the settled colour, for
 * code that draws outside CSS.
 */
export function readColors<T>(at: Element, read: (color: (token: string) => string) => T): T {
	let probe = document.createElement("span");
	probe.hidden = true;
	at.append(probe);
	try {
		return read((token) => {
			probe.style.color = `var(${token})`;
			return getComputedStyle(probe).color;
		});
	} finally {
		probe.remove();
	}
}
