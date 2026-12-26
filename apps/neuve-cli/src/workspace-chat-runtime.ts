import { basename, join } from "node:path";
import { realpath } from "node:fs/promises";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { config } from "@ace/host/host-config";
import { createCatalogue } from "@ace/channel/models";
import { StorageProfile } from "../../../scripts/pi-storage.ts";
import { Starter, storeLocationIn } from "@neuve/records-core";
import { SharedWork } from "@neuve/records-core/shared-work";
import {
  budgetSharedWork,
  closeWorkerBudget,
  workerBudget,
} from "../../../packages/harness/src/budget/local.ts";
import { acquireAgent } from "../../../packages/harness/src/budget/pool.ts";
import { type Models, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { routeCandidate } from "@neuve/runtime/routing";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineDoc,
  type Cursor,
  type Extension,
  type Harness,
} from "@earendil-works/pi-durable";
import {
  ApprovalRequestsDefinition,
  type ApprovalRequest,
} from "@ace/channel/protocol";
import type { WorkerAdmission } from "@ace/host/worker-runtime";
import {
  accountModels,
  accountProviderId,
  chatRuntimeExtension,
  ChatRuntimeBridge,
  NativeHeads,
  turnRecoveryStore,
  type AccountStatusSource,
  type ApprovalStore,
} from "@neuve/harness/chat-runtime";
import type {
  BridgeOptions,
  RuntimeRegistryShape,
} from "@neuve/harness/chat-runtime";
import {
  codexRuntimeOptions,
  defaultClaudeWorkingFolder,
  harnessRuntimes,
  protocolLogs,
} from "@neuve/harness/runtimes";
import {
  accountForProvider,
  AccountDirectory,
  AccountStore,
  RuntimeRegistry,
  RuntimeUnavailable,
  type AccountStatus,
  type AccountName,
} from "@neuve/runtime";
import { Context, Effect, Layer, ManagedRuntime, Scope, Stream } from "effect";
import { thisBuild } from "./cli-command.ts";

export type ChatRuntimeSources = {
  registry: RuntimeRegistryShape;
  statuses: AccountStatusSource;
  skills?: { home: string; carried?: string | undefined };
  unavailable?(): boolean;
  /** Where this process's runtime sessions write their protocol logs: its channel's own folder. */
  logIn?(folder: string, report: (path: string, error: unknown) => void): void;
  close?(): Promise<void>;
};

type ClaudeRuntimeConfig = Exclude<
  NonNullable<Parameters<typeof harnessRuntimes>[0]>["claude"],
  false | undefined
>;

/** One lazy registry and account-store scope, shared by all chats in this process. */
export function productionChatSources(options: {
  home: string;
  carriedSkills?: string | undefined;
  claude?: ClaudeRuntimeConfig;
  environment?: Readonly<Record<string, string | undefined>>;
}): ChatRuntimeSources & {
  checkAccounts(): Promise<void>;
  close(): Promise<void>;
} {
  const claude: ClaudeRuntimeConfig = {
    cwd: defaultClaudeWorkingFolder(options.home),
    oauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    ...options.claude,
  };
  let ensureStatuses: Effect.Effect<AccountStore.AccountStatusesShape | void> =
    Effect.void;
  // A worker learns its channel's folder after its sources exist; sessions open only after that.
  let logs: ReturnType<typeof protocolLogs> | undefined;
  const runtime = ManagedRuntime.make(
    Layer.unwrap(
      Effect.gen(function* () {
        const directory = yield* AccountStore.retryingDirectory(options.home);
        return harnessRuntimes({
          accountDirectory: Layer.succeed(AccountDirectory, directory),
          claude,
          environment: options.environment ?? process.env,
          codex: {
            ...codexRuntimeOptions(options.home, thisBuild()),
            log: (account) => logs?.(account),
          },
        }).pipe(
          // Subscribe before exposing the registry: account events have no replay.
          Layer.tap((services) =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              const start = yield* Effect.cachedWithTTL(
                Effect.gen(function* () {
                  const child = yield* Scope.fork(scope);
                  return yield* AccountStore.makeStatuses(
                    options.home,
                    Context.get(services, RuntimeRegistry),
                  ).pipe(
                    Effect.provideService(Scope.Scope, child),
                    Effect.onExit((exit) =>
                      exit._tag === "Failure"
                        ? Scope.close(child, exit)
                        : Effect.void,
                    ),
                  );
                }),
                (exit) => (exit._tag === "Success" ? Infinity : 0),
              );
              ensureStatuses = start.pipe(
                Effect.catch((error) => Effect.logWarning(error.message)),
              );
              yield* ensureStatuses;
            }),
          ),
        );
      }),
    ),
  );
  // ManagedRuntime builds its layer once; all concurrent callers await that build.
  const registry = (name: AccountName) =>
    Effect.tryPromise({
      try: () => runtime.runPromise(RuntimeRegistry),
      catch: () =>
        new RuntimeUnavailable({ account: name, reason: "start-failed" }),
    }).pipe(
      Effect.flatMap((registry) => ensureStatuses.pipe(Effect.as(registry))),
    );
  const source = AccountStore.statusSource(options.home);
  let unavailable = false;
  const current = () => {
    try {
      const statuses = source.current();
      unavailable = false;
      return statuses;
    } catch {
      unavailable = true;
      return [];
    }
  };
  const subscriptions = new Set<() => void>();
  let closing: Promise<void> | undefined;
  return {
    skills: { home: options.home, carried: options.carriedSkills },
    registry: {
      accountEvents: Stream.unwrap(
        Effect.tryPromise(() => runtime.runPromise(RuntimeRegistry)).pipe(
          Effect.map((registry) => registry.accountEvents),
        ),
      ).pipe(Stream.catch(() => Stream.empty)),
      capabilities: (name) =>
        registry(name).pipe(Effect.flatMap((r) => r.capabilities(name))),
      continuation: (name) =>
        registry(name).pipe(Effect.flatMap((r) => r.continuation(name))),
      openSession: (name, policy, start) =>
        registry(name).pipe(
          Effect.flatMap((r) => r.openSession(name, policy, start)),
        ),
      probe: (name) =>
        registry(name).pipe(Effect.flatMap((r) => r.probe(name))),
      signOut: (name) =>
        registry(name).pipe(Effect.flatMap((r) => r.signOut(name))),
    },
    statuses: {
      current,
      subscribe: (listener: (statuses: readonly AccountStatus[]) => void) => {
        try {
          const stop = source.subscribe((statuses) => {
            unavailable = false;
            listener(statuses);
          });
          const unsubscribe = () => {
            if (subscriptions.delete(unsubscribe)) stop();
          };
          subscriptions.add(unsubscribe);
          return unsubscribe;
        } catch {
          unavailable = true;
          listener([]);
          return () => {};
        }
      },
    },
    checkAccounts: () =>
      runtime.runPromise(
        Effect.gen(function* () {
          const statuses = yield* ensureStatuses;
          if (statuses !== undefined) yield* statuses.checkAll;
        }),
      ),
    unavailable: () => unavailable,
    logIn: (folder, report) => {
      logs = protocolLogs(folder, report);
    },
    close: () =>
      (closing ??= Promise.resolve().then(async () => {
        for (const stop of subscriptions) stop();
        await runtime.dispose();
      })),
  };
}

function sourceModels(
  models: Models,
  native: Models,
  sources: ChatRuntimeSources,
): Models {
  if (!sources.unavailable) return models;
  return {
    ...models,
    getModel(provider, id) {
      sources.statuses.current();
      if (sources.unavailable?.() && !native.getProvider(provider))
        throw new Error(`The selected account ${provider} cannot run here.`);
      return models.getModel(provider, id);
    },
  };
}
type AskAgent = NonNullable<BridgeOptions["askAgent"]>;

/** A chat's native process and VM share one place until both have stopped. */
export function channelAgents() {
  type Place = {
    users: Set<() => void>;
    queued: boolean;
    grant: Awaited<ReturnType<AskAgent>>;
  };
  const places = new Map<number, Place>();
  const opening = new SharedWork<void>();
  const askAgent: AskAgent = async ({
    chat,
    command,
    folder,
    signal,
    onQueued,
  }) => {
    signal.throwIfAborted();
    const place = places.get(chat) ?? {
      users: new Set<() => void>(),
      queued: false,
      grant: undefined,
    };
    places.set(chat, place);
    const queued = () => onQueued?.();
    place.users.add(queued);
    const release = async () => {
      if (!place.users.delete(queued) || place.users.size) return;
      places.delete(chat);
      await place.grant?.release();
    };
    try {
      if (place.queued) queued();
      if (!place.grant) {
        await opening.run({
          scope: "agent",
          key: String(chat),
          signal,
          run: async (shared) => {
            const grant = await acquireAgent({
              folder,
              command,
              signal: shared,
              onQueued: () => {
                place.queued = true;
                for (const notify of place.users) notify();
              },
            });
            if (shared.aborted) {
              await grant?.release();
              shared.throwIfAborted();
            }
            place.queued = false;
            place.grant = grant;
            return { kind: "succeeded", value: undefined };
          },
        });
      }
      signal.throwIfAborted();
      if (place.grant) {
        const { descriptor } = place.grant;
        return descriptor === undefined ? { release } : { release, descriptor };
      }
    } catch (error) {
      await release();
      throw error;
    }
    await release();
    return undefined;
  };
  return { askAgent, holdsAgent: (chat: number) => !!places.get(chat)?.grant };
}

export type WorkerChatRuntime = {
  models: Models;
  askAgent: AskAgent;
  holdsAgent(chat: number): boolean;
  owns(provider: string): boolean;
  ownTools(provider: string): boolean;
  extensions: readonly Extension[];
  attach(
    harness: Harness,
    admission?: Pick<
      WorkerAdmission,
      "onStop" | "onApprovalAnswer" | "requestAttendance" | "commandPermissions"
    >,
  ): void | Promise<void>;
  close(): Promise<void>;
};

const ApprovalRequestsDoc = defineDoc(ApprovalRequestsDefinition);

export function approvalRecords(harness: Harness): ApprovalStore {
  const context = BACKGROUND_CONTEXT;
  const close = (
    chat: Parameters<ApprovalStore["close"]>[0],
    requests: ReadonlySet<string>,
    end: Parameters<ApprovalStore["close"]>[2] | { reason: "restarted" },
  ) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(ApprovalRequestsDoc, chat);
      for (const request of doc.requests) {
        if (request.state.kind === "open" && requests.has(request.requestId))
          request.state = { kind: "closed", ...end, at: Date.now() };
      }
    }, context);
  return {
    async restart() {
      let cursor: Cursor | undefined;
      do {
        const page = await harness.commit(
          (tx) => tx.scanConversations({}, 256, cursor),
          context,
        );
        for (const { id } of page.items) {
          const doc = await harness.snapshot(ApprovalRequestsDoc, id, context);
          const open = new Set(
            doc?.requests
              .filter((request) => request.state.kind === "open")
              .map((request) => request.requestId),
          );
          if (open.size) await close(id, open, { reason: "restarted" });
        }
        cursor = page.next;
      } while (cursor);
    },
    async open(chat, event) {
      const { requestId, callId, input, asked, at, toolName, work } = event;
      const origin =
        toolName !== undefined
          ? { toolName }
          : work !== undefined
            ? { work }
            : undefined;
      if (!origin)
        throw new Error("An approval request must name a tool or work.");
      const record: ApprovalRequest = {
        requestId,
        callId,
        input,
        asked: asked ?? { kind: "unrecognised" },
        openedAt: Date.parse(at),
        state: { kind: "open" },
        ...origin,
      };
      await harness.commit(async (tx) => {
        const doc = await tx.doc(ApprovalRequestsDoc, chat);
        if (!doc.requests.some((request) => request.requestId === requestId))
          doc.requests.push(record);
      }, context);
    },
    close,
    async watch(chat, reply) {
      const watch = await harness.watchDoc(ApprovalRequestsDoc, chat, context);
      if (!watch) throw new Error("The approval request document is missing.");
      const publish = async (doc: typeof watch.value) => {
        for (const { requestId, state } of doc?.requests ?? []) {
          if (state.kind === "closed" && state.reason === "message")
            await reply({ requestId, decision: "deny" });
        }
      };
      watch.start(publish);
      void publish(watch.value);
      return async () => {
        await watch.stop();
      };
    },
  };
}
export async function workspaceChatRuntime(
  native: Models,
  stateDirectory: string,
  sources?: ChatRuntimeSources,
  channel?: string,
  executor?: BridgeOptions["executor"],
): Promise<WorkerChatRuntime> {
  const agents = channelAgents();
  if (!sources)
    return {
      models: native,
      ...agents,
      owns: () => false,
      ownTools: () => false,
      extensions: [],
      attach: () => {},
      close: async () => {},
    };
  const log = (event: string, fields: Readonly<Record<string, unknown>>) =>
    process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
  sources.logIn?.(stateDirectory, (path, error) =>
    log("chat-runtime.protocol-log.failed", {
      path,
      cause: error instanceof Error ? error.message : String(error),
    }),
  );
  const profile = config.environment?.["NEUVE_WORKSPACE_PROFILE"];
  const heads = await NativeHeads.open(stateDirectory);
  let budget: ReturnType<typeof workerBudget> | undefined;
  const sharedTransport = () =>
    (budget ??= workerBudget().catch((error: unknown) => {
      budget = undefined;
      throw error;
    }));
  const recovery = await (async () => {
    if (!profile) return undefined;
    const { paths } = StorageProfile.parse(JSON.parse(profile));
    const location = storeLocationIn(
      join(await realpath(paths.captures), "coding"),
    );
    return turnRecoveryStore(location, {
      namespace: basename(stateDirectory),
      log,
      transport: {
        claim: async (request) =>
          budgetSharedWork(await sharedTransport()).claim(request),
        recover: async () => {
          await (await sharedTransport()).recoverSharedWork();
        },
      },
      wake: (signal) =>
        Effect.runPromise(
          Starter.ensureWorkerAt(location, {
            command: thisBuild(),
            waitForReady: true,
          }).pipe(Effect.asVoid, Effect.provide(BunFileSystem.layer)),
          { signal },
        ),
    });
  })().catch(async (error: unknown) => {
    await heads.close();
    throw error;
  });
  const bridge = new ChatRuntimeBridge({
    registry: sources.registry,
    askAgent: agents.askAgent,
    channel,
    ...(executor === undefined ? {} : { executor }),
    ...(recovery === undefined ? {} : { recovery: recovery.driver }),
    heads,
    ...(sources.skills === undefined ? {} : { skills: sources.skills }),
    log,
  });
  try {
    const layer = await accountModels(native, { ...sources, bridge, log });
    const extension = chatRuntimeExtension(bridge, layer.owns, approvalRecords);
    return {
      models: sourceModels(layer.models, native, sources),
      ...agents,
      owns: layer.owns,
      ownTools: layer.ownTools,
      extensions: extension.extensions,
      attach(harness, admission) {
        admission?.requestAttendance?.(layer.owns);
        return extension.attach(harness, admission);
      },
      close: async () => {
        await extension.close();
        await layer.close();
        await recovery?.close();
        if (budget) await closeWorkerBudget();
      },
    };
  } catch (error) {
    await bridge.close();
    await recovery?.close();
    throw error;
  }
}

const nativeCatalogue = createCatalogue({});

export async function workspaceChatModels(
  native: Models = nativeCatalogue,
  sources?: ChatRuntimeSources,
) {
  if (!sources)
    return { current: () => [], candidates: () => [], close: async () => {} };
  const bridge = new ChatRuntimeBridge({
    registry: sources.registry,
    heads: await NativeHeads.open(),
  });
  const layer = await accountModels(native, { ...sources, bridge });
  const signedIn = () =>
    layer.models
      .getModels()
      .filter(
        (model) =>
          layer.owns(model.provider) &&
          sources.statuses
            .current()
            .some(
              (status) =>
                status.name ===
                  (accountForProvider(model.provider) ?? model.provider) &&
                status.signIn.state === "signed-in",
            ),
      );
  return {
    candidates: () =>
      signedIn().map((model) =>
        routeCandidate(model, {
          account: accountForProvider(model.provider) ?? model.provider,
          efforts: getSupportedThinkingLevels(model),
        }),
      ),
    current: () =>
      signedIn().map((model) => {
        const account = accountForProvider(model.provider);
        return {
          provider: model.provider,
          modelId: model.id,
          efforts: model.reasoning ? getSupportedThinkingLevels(model) : [],
          ...(account === undefined ? {} : { account }),
        };
      }),
    close: () => layer.close(),
  };
}

/**
 * A coding session's default model on a Claude route: the account's model row that resolves to the
 * route's model (Claude Code lists Opus as `opus`, resolving to `claude-opus-5-5`), so a chat with no
 * model named runs what reviews run. Refused in plain words when the account isn't signed in or its
 * Claude Code doesn't offer that model.
 */
export function claudeDefaultModel(
  route: { account: { name: string }; model: string },
  statuses: readonly AccountStatus[],
): { provider: string; modelId: string } {
  const name = route.account.name;
  const check = `neuve auth status ${name} --check`;
  const status = statuses.find((entry) => entry.name === name);
  if (
    status?.signIn.state === "runtime-unavailable" &&
    status.signIn.reason === "not-installed"
  )
    throw new Error(
      `Claude Code isn't installed for account ${name}: there's no claude on PATH. Install Claude Code, run claude auth login, then ${check}.`,
    );
  const state = status?.signIn.state;
  if (state === "not-signed-in" || state === "credential-rejected")
    throw new Error(
      `Claude Code isn't signed in for account ${name}. Run claude auth login, then ${check}.`,
    );
  if (state !== "signed-in")
    throw new Error(
      `Neuve doesn't know yet whether Claude Code is signed in for account ${name}. Run ${check}.`,
    );
  const row =
    status?.models?.find(
      (entry) => entry.id !== "default" && entry.resolvedModel === route.model,
    ) ??
    status?.models?.find((entry) => entry.id === route.model) ??
    status?.models?.find((entry) => entry.resolvedModel === route.model);
  if (row === undefined)
    throw new Error(
      `Claude Code for account ${name} doesn't offer ${route.model}, the model reviews run on. Run ${check} to read its models again, or pick another model for this chat.`,
    );
  return {
    provider: accountProviderId(nativeCatalogue, name),
    modelId: row.id,
  };
}
