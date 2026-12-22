/**
 * A team link is a hosted service's HTTPS origin and, optionally, one channel's ID. It carries no
 * secret: whoever opens it signs in there.
 */
const CHANNEL = /^[a-z0-9-]{1,64}$/;

export function teamLink(origin: string, channel?: string): string {
	return `${origin}/${channel ? `?channel=${channel}` : ""}`;
}

/** The channel a page's address names, or undefined for anything that isn't a channel's ID. */
export function linkedChannel(search: string): string | undefined {
	const channel = new URLSearchParams(search).get("channel");
	return channel && CHANNEL.test(channel) ? channel : undefined;
}

/**
 * The link `text` holds, rebuilt from its origin and channel, or undefined for anything else. A
 * link with a user name, a path, a fragment or another parameter is refused, not trimmed, because
 * those are where a credential would be.
 */
export function parseTeamLink(text: string): string | undefined {
	const url = URL.parse(text.trim());
	if (!url || url.protocol !== "https:" || url.username || url.password) return;
	if (url.pathname !== "/" || url.hash) return;
	const params = [...url.searchParams];
	if (!params.length) return teamLink(url.origin);
	const [name, channel] = params[0]!;
	if (params.length > 1 || name !== "channel" || !CHANNEL.test(channel)) return;
	return teamLink(url.origin, channel);
}
