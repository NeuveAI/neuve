/** A message the person has to act on: it shows in full and stays until they close it. */
export const LASTING = { duration: Infinity } as const;

/** What the host refused or kept for a channel or one of its chats. The next one takes its place, without its button. */
export const refusal = (channel: string, chat?: number) =>
	({ id: `refused-${channel}-${chat ?? ""}`, action: undefined, ...LASTING });
