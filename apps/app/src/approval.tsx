import { Button, Code, Diff, patchFile, RequestCard, RequestCardBody, RequestCardFooter, RequestCardHead, RequestDetails } from "@ace/ui";
import { IconHand } from "@ace/ui/icons";
import { useLocalAtom } from "@ace/ui/local-atom";

import type { ApprovalCardView } from "./approval-card";
import { host } from "./host";

type Decision = "allow" | "deny";

/**
 * Sends one answer and resolves to the channel's refusal, if any. The reply is not read: the card
 * changes only when the channel's approval-requests event says so.
 */
async function answerApproval(
	channel: string,
	chat: number,
	author: string,
	requestId: string,
	decision: Decision,
): Promise<string | undefined> {
	try {
		await host.channel(channel, { op: "approval-answer", chat, author, requestId, decision });
	} catch (cause) {
		return cause instanceof Error ? cause.message : String(cause);
	}
}

const CODE =
	"rounded-md bg-code px-3 py-2 text-xs/4.5 [&_pre]:!whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]";

/** A file's diff in the app's diff view, or as diff text when the view would drop any of it. */
function Change({ patch }: { patch: string }) {
	const file = patchFile(patch);
	return file
		? <Diff patch={patch} file={file} hunkSeparators="metadata" overflow="wrap" />
		: <Code className={CODE} source={patch} language="diff" />;
}

/**
 * One open request's card. Someone who may not answer reads that it waits for `owner`. `sending`
 * and `error` belong to this request's own answer; `requester` names a plan's agent whose request
 * shows in the chat that planned it.
 */
export function ApprovalCard({ view, mayAnswer, owner, sending, error, answer, requester }: {
	view: ApprovalCardView;
	mayAnswer: boolean;
	owner: string;
	sending?: Decision;
	error?: string;
	answer: (decision: Decision) => void;
	requester?: string;
}) {
	return (
		<RequestCard aria-label={view.title} className="mb-2 overflow-hidden">
			<RequestCardHead
				icon={IconHand}
				title={<span className="min-w-0 [overflow-wrap:anywhere]">{view.title}</span>}
				meta={requester === undefined ? undefined : <>Requested by {requester}</>}
			/>
			<RequestCardBody className="flex flex-col gap-2">
				{view.notes.map((note) => (
					<p key={note} className="text-xs font-medium text-warning-strong">{note}</p>
				))}
				{view.code && <Code className={CODE} source={view.code.text} language={view.code.language} />}
				{view.changes.map((change, index) => (
					<div key={index} className="flex min-w-0 flex-col gap-1">
						<p className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
							<span className="text-muted-foreground">{change.kind}</span> {change.path}
						</p>
						{change.to !== undefined && (
							<p className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">
								<span className="text-muted-foreground">Moved to</span> {change.to}
							</p>
						)}
						{change.patch && <Change patch={change.patch} />}
					</div>
				))}
				{view.rows.length > 0 && (
					<dl className="grid grid-cols-[minmax(4.5rem,auto)_1fr] gap-x-3 gap-y-1 text-xs/4.5">
						{view.rows.map((row, index) => (
							<div key={index} className="contents">
								<dt className="text-muted-foreground">{row.key}</dt>
								<dd className="min-w-0 font-mono break-all whitespace-pre-wrap">{row.value}</dd>
							</div>
						))}
					</dl>
				)}
				{view.text !== undefined && <p className="text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{view.text}</p>}
				{view.reason !== undefined && (
					<p className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{view.reason}</p>
				)}
				{view.note && <p className="text-xs text-muted-foreground">{view.note}</p>}
				<RequestDetails open={view.partial}>
					<Code className={CODE} source={view.details} language="json" />
				</RequestDetails>
			</RequestCardBody>
			{!mayAnswer && (
				<RequestCardFooter>
					<p className="text-xs">Waiting for {owner} to answer</p>
				</RequestCardFooter>
			)}
			{mayAnswer && (
				<RequestCardFooter className="items-center justify-between gap-3">
					<p role={error ? "alert" : undefined} className="min-w-0 text-xs text-destructive [overflow-wrap:anywhere]">{error}</p>
					<div className="flex shrink-0 gap-2">
						<Button
							variant="outline"
							disabled={!!sending}
							focusableWhenDisabled
							onClick={() => answer("deny")}
						>
							{sending === "deny" ? "Denying…" : "Deny"}
						</Button>
						{!view.unreadable && (
							<Button
								disabled={!!sending}
								focusableWhenDisabled
								onClick={() => answer("allow")}
							>
								{sending === "allow" ? "Allowing…" : "Allow"}
							</Button>
						)}
					</div>
				</RequestCardFooter>
			)}
		</RequestCard>
	);
}

/**
 * Answers one request. After a sent answer the buttons stay disabled until the channel's event
 * changes the request; a refusal shows its reason and lets the person answer again.
 */
export function Approval({ channel, chat, user, view, mayAnswer, owner, requester }: {
	channel: string;
	chat: number;
	user: string;
	view: ApprovalCardView;
	mayAnswer: boolean;
	owner: string;
	requester?: string;
}) {
	const [sending, setSending] = useLocalAtom<Decision | undefined>(() => undefined);
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	return (
		<ApprovalCard
			view={view}
			requester={requester}
			mayAnswer={mayAnswer}
			owner={owner}
			sending={sending}
			error={error}
			answer={(decision) => {
				setSending(decision);
				setError(undefined);
				void answerApproval(channel, chat, user, view.request, decision).then((refused) => {
					if (refused === undefined) return;
					setError(refused);
					setSending(undefined);
				});
			}}
		/>
	);
}
