import type { Item } from "./transcript";

/** Whether the chat's run is still writing this reply: `turn` is the one its newest input started. */
export function underWay(reply: Extract<Item, { kind: "reply" }>, busy: boolean, turn: number | undefined): boolean {
	return busy && reply.turn === turn;
}
