/**
 * GitHub avatar URL for a user or organization.
 * Prefer the numeric user ID when known; logins redirect.
 */
export function avatar(user: number | string): string {
	return typeof user === "number"
		? `https://avatars.githubusercontent.com/u/${user}?v=4`
		: `https://github.com/${user}.png`;
}

/** A name as its letters and colour read it: an address counts up to its @. */
const handle = (name: string) => name.replace(/@.*$/, "").trim().toLowerCase();

/** The colour behind a person's initials: one of a few, always the same for the same name. */
export function face(name: string): string {
	let sum = 0;
	for (let letter of handle(name)) sum += letter.codePointAt(0)!;
	return ["var(--face)", "var(--face-2)", "var(--face-3)"][sum % 3]!;
}

/** Two initials for a person without a picture: of the first and last part of the name, or the start of a name in one part. */
export function initials(name: string): string {
	let parts = handle(name).split(/[\s._-]+/).filter(Boolean);
	let letters = parts.length > 1 ? parts[0]![0]! + parts.at(-1)![0]! : parts[0]?.slice(0, 2);
	return letters?.toUpperCase() || "?";
}
