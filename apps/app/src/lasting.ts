/** A message the person has to act on: it stays until they close it, clear of the composer. */
export const LASTING = { duration: Infinity, position: "top-right" } as const;

/** A refusal about a channel or one of its chats. The next one takes its place, without its button. */
export const refusal = (channel: string, chat?: number) =>
	({ id: `refused-${channel}-${chat ?? ""}`, action: undefined, ...LASTING });
