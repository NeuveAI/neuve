import { type ReactNode, useEffect, useMemo, useRef } from "react";

import { ChatComposer, type ChatComposerHandle, type SendPayload, serialize, toast, useMedia } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";
import type { ChatMode } from "@ace/channel/protocol";

import { type Mentionable, MODES, useMentions } from "./composer";
import { useChatMode } from "./composer-mode";
import { host } from "./host";
import { ownScope } from "./hosted";

type Props = Mentionable & {
	channel: string;
	chat: number;
	user: string;
	entry: number;
	text: string;
	/** The chat's stored mode, as the message box has it. */
	chatMode?: ChatMode;
	/** Shown before Save, as the message box shows it before Send. */
	accessory?: ReactNode;
	/** Whether the person may ask agents. */
	agents: boolean;
	onDone: () => void;
};

/**
 * The composer in edit mode, holding one of the user's messages. It closes once the channel stores
 * the edit, so a refused edit keeps the new text for another try; Escape or its X cancels.
 */
export function EditMessage({ channel, chat, user, entry, text, chatMode, accessory, agents, members, builds, thread, neuve, onDone }: Props) {
	const composer = useRef<ChatComposerHandle>(null);
	const [pending, setPending] = useLocalAtom(() => false);
	// What the box writes for the stored text, which can differ from it in form alone.
	const given = useRef("");
	useEffect(() => {
		composer.current?.set(text);
		const doc = composer.current?.get();
		given.current = doc ? serialize(doc).trim() : text.trim();
	}, [text]);
	const [mode] = useChatMode(channel, chat, chatMode);
	const modes = useMemo(() => MODES.filter((value) => value.id === mode), [mode]);
	const mentions = useMentions({ agents, members, builds, thread, neuve });
	const phone = useMedia("(width < 40rem)");
	const save = (doc: SendPayload["doc"]) => {
		const body = serialize(doc).trim();
		if (body === given.current) return onDone();
		const input = composer.current;
		setPending(true);
		host.channel(channel, { op: "edit", chat, author: user, entry, text: body }).then(
			() => {
				input?.accepted(doc);
				// Cancelled meanwhile, this edit has no say over one opened since.
				if (composer.current) onDone();
			},
			(error: Error) => {
				setPending(false);
				toast.error("Could not edit the message", { description: error.message });
			},
		);
	};
	return (
		<ChatComposer
			ref={composer}
			className="row-span-4 grid-rows-subgrid"
			scope={ownScope(`/channels/${channel}/${chat}/edit`)}
			tools={!phone}
			placeholder="Edit your message"
			accessory={accessory}
			mentions={mentions}
			editing
			modes={modes}
			submitBusy={pending}
			submitLabel="Saving"
			canSend={!pending}
			clearOnSend={false}
			onCancelEdit={onDone}
			onSend={({ doc }) => save(doc)}
		/>
	);
}
