import type { ApprovalHistory, ApprovalRequest, ChatId } from "@ace/channel/protocol";
import { DISCONNECTED } from "@ace/host/gateway-client";
import { CHANNEL_CLOSED, type Event } from "@ace/host/protocol";
import { atom, createStore } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import { useEffect, useMemo } from "react";

import { host, onOpen } from "./host";
import { hold, RECOVERIES, STABLE } from "./transcript";

type RequestsEvent = Extract<Event, { kind: "approval-requests" }>;

/** The step a request is about, while the chat still holds it. */
export type RequestStep = NonNullable<ApprovalHistory["origins"][string]["step"]>;
export type RequestMessage = ApprovalHistory["messages"][number];
/** Unreadable requests repeat their ids across chats, so `key` names the chat too. */
export type RequestRow = { key: string; request: ApprovalRequest; step?: RequestStep };
/** The requests one message led to, oldest first; a request with no known message is alone in its group. */
export type RequestGroup = { key: string; chat: ChatId; message?: RequestMessage; rows: RequestRow[] };

const store = createStore();
/** Each open channel's groups by chat once its list is complete; false where the host can't send one. */
const lists = atom<Record<string, Record<ChatId, RequestGroup[]> | false>>({});

function set(channel: string, list: Record<ChatId, RequestGroup[]> | false | undefined) {
	store.set(lists, ({ [channel]: _, ...rest }) => list === undefined ? rest : { ...rest, [channel]: list });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One chat's requests under the messages that led to them. A row or group that reads as it did in
 * `before` is that same object, so only what changed is drawn again.
 */
export function groupRequests({ chat, requests, history }: RequestsEvent, before: RequestGroup[] = []): RequestGroup[] {
	const messages = new Map(history?.messages.map((message) => [message.entry, message]));
	const drawn = new Map(before.map((group) => [group.key, group]));
	const rows = new Map(before.flatMap((group) => group.rows.map((row) => [row.key, row])));
	const groups = new Map<string, RequestGroup>();
	for (const request of requests) {
		const { message: entry, step } = history?.origins[request.requestId] ?? {};
		const message = entry === undefined ? undefined : messages.get(entry);
		const key = `${chat}/${request.requestId}`;
		const kept = rows.get(key);
		const row = kept && same([kept.request.state, kept.step], [request.state, step])
			? kept
			: { key, request, ...(step && { step }) };
		const group = message ? `${chat}#${message.entry}` : key;
		const open = groups.get(group);
		if (open) open.rows.push(row);
		else groups.set(group, { key: group, chat, ...(message && { message }), rows: [row] });
	}
	return [...groups.values()].map((group) => {
		const kept = drawn.get(group.key);
		return kept && same(kept.message, group.message) && kept.rows.length === group.rows.length
				&& kept.rows.every((row, index) => row === group.rows[index])
			? kept
			: group;
	});
}

const again = new Map<string, () => void>();

/** Asks for a channel's list once more, for a person who tries its chat again after both had failed. */
export function retryRequests(channel: string) {
	again.get(channel)?.();
}

/**
 * Keeps the channel's list of permission requests while its tabs are open, whichever of them are.
 * It has a watch of its own, opened again as a chat's is, and nothing it brings reaches a chat.
 * The list on screen stays until a new one is complete. `ready` is false while the channel can't
 * be watched.
 */
export function useChannelRequests(channel: string, placement: string, ready: boolean) {
	useEffect(() => {
		if (!ready) return;
		const release = hold(channel);
		let watch = 0;
		let recoveries = 0;
		let started = 0;
		let down = false;
		const start = () => {
			const version = ++watch;
			const current = () => version === watch;
			started = Date.now();
			down = false;
			const ended = (reason?: string) => {
				if (!current() || host.status !== "open") return;
				if (reason !== undefined) {
					if (Date.now() - started > STABLE) recoveries = 0;
					if (recoveries++ < RECOVERIES) return start();
				}
				down = true;
				set(channel, undefined);
			};
			let replay: Record<ChatId, RequestsEvent> | undefined = {};
			host.channel(channel, { op: "watch", channelApprovals: true }, {
				event(event) {
					if (!current()) return;
					const list = store.get(lists)[channel] || {};
					if (event.kind === "approval-requests") {
						if (replay) replay[event.chat] = event;
						else set(channel, { ...list, [event.chat]: groupRequests(event, list[event.chat]) });
					} else if (event.kind === "live" && replay) {
						set(channel, Object.fromEntries(
							Object.values(replay).map((event) => [event.chat, groupRequests(event, list[event.chat])]),
						));
						replay = undefined;
					}
				},
				closed: ended,
			}).catch((error: Error) => {
				if (!current()) return;
				if (error.message === DISCONNECTED || error.message === CHANNEL_CLOSED) return ended(error.message);
				// A channel that answers but refuses the list has a host that can't send it.
				host.channel(channel, { op: "info" }).then(() => {
					if (!current()) return;
					down = true;
					set(channel, false);
				}, () => ended());
			});
		};
		start();
		again.set(channel, () => down && start());
		const off = onOpen(() => {
			recoveries = 0;
			start();
		});
		return () => {
			watch++;
			off();
			again.delete(channel);
			set(channel, undefined);
			release();
		};
	}, [channel, placement, ready]);
}

/** Whether the host sends the channel's list; undefined until it has. */
export function useRequestsOffered(channel: string): boolean | undefined {
	return useAtomValueRawSync(
		useMemo(() => atom((get) => {
			const list = get(lists)[channel];
			return list && true;
		}), [channel]),
		{ store },
	);
}

/** Every request in the channel by the message that led to it, oldest first across its chats; undefined until all are known. */
export function useRequestGroups(channel: string): RequestGroup[] | undefined {
	return useAtomValueRawSync(
		useMemo(() => atom((get) => {
			const list = get(lists)[channel];
			return list
				? Object.values(list).flat().sort((a, b) => a.rows[0]!.request.openedAt - b.rows[0]!.request.openedAt)
				: undefined;
		}), [channel]),
		{ store },
	);
}
