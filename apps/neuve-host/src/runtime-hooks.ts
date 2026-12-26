import type { WorkerSetup } from "./worker-runtime";
import type { HostOptions } from "./host";

export type RuntimeHooks = {
	/** The configured worker implements Neuve's channel provenance extension. */
	channelProvenance?: boolean;
	workerCloseTimeoutMs?: number;
	nativeSources?: import("./native-source-lifecycle").NativeSources;
	worker?: WorkerSetup;
	modelAvailability?(): readonly import("@ace/channel/protocol").ModelRef[];
	host?: HostOptions;
	/**
	 * Where isolates run, for a command that starts no host and so has not yet started a stopped
	 * container again. Asked once a channel is made, or an isolated channel's worker starts or its isolates are torn down.
	 */
	isolates?(): string | undefined;
	checkAccounts?(): Promise<void>;
	listening?(port: number): void | Promise<void>;
	/** A released process can take over its own terminal after a clean close. */
	onUpgrade?(restart: (replace: (environment?: NodeJS.ProcessEnv) => never) => void): void;
	command?(args: readonly string[]): Promise<number | undefined>;
	onFork?(source: string, fork: string): Promise<void>;
};
let hooks: Readonly<RuntimeHooks> = Object.freeze({});
export function configureRuntime(value: RuntimeHooks): void { hooks = Object.freeze({...hooks, ...value}); }
export function runtimeHooks(): Readonly<RuntimeHooks> { return hooks; }
