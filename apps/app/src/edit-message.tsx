import { useEffect, useRef } from "react";

import { ChatComposer, type ChatComposerHandle, type SendPayload, serialize, toast, useMedia } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { ownScope } from "./hosted";

type Props = {
	channel: string;
	chat: number;
	user: string;
	entry: number;
	text: string;
	onDone: () => void;
};

/**
 * The composer in edit mode, holding one of the user's messages. It closes once the channel stores
 * the edit, so a refused edit keeps the new text for another try; Escape or its X cancels.
 */
export function EditMessage({ channel, chat, user, entry, text, onDone }: Props) {
	const composer = useRef<ChatComposerHandle>(null);
	const [pending, setPending] = useLocalAtom(() => false);
	useEffect(() => composer.current?.set(text), [text]);
	const phone = useMedia("(width < 40rem)");
	const save = (doc: SendPayload["doc"]) => {
		const body = serialize(doc).trim();
		if (body === text.trim()) return onDone();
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
			editing
			submitBusy={pending}
			submitLabel="Saving"
			canSend={!pending}
			clearOnSend={false}
			onCancelEdit={onDone}
			onSend={({ doc }) => save(doc)}
		/>
	);
}
