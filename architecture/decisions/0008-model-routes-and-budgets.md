# 0008: Model routes and budgets

## Status

Accepted.

## Context

Review stages and coding sessions share account limits. A route must identify which deployment and budget a call consumes.

## Choose a deployment

The [owner's routing decision](../../docs/model-routing.md) extends the built-in routes. The [connection guide](../../docs/model-routing.md) shows how to configure one host. The router runs in the caller and uses pi's existing Chat Completions adapter. The developer can choose a local model, a gateway, a direct key or a native account without an additional service.

The [selector](../../packages/runtime/src/routing.ts) takes the task, permitted destinations, tested capabilities, account windows, policy and current time. Preview and admission use the same function. The first matching rule owns its ordered alternatives and its fallback. An unavailable pin holds. A reset makes an earlier observation unusable. Only a recent provider report can satisfy a threshold. A task with no evidence of complexity stays unknown. The selector sends no prompt to a classifier.

The [channel's model settings](../../packages/channel/src/model-settings.ts) save the choice alongside pi's pending selection. A continuing conversation keeps that choice through retries and recovery. A change across providers requires a fresh chat. The transport checks the active restrictions and the assembled context again after tool calls. The [host policy reader](../../packages/runtime/src/routing-store.ts) requires private local settings, rejects an invalid managed policy and scopes each key to its server name and base URL.

A [hosted turn](../state-flows/ace/hosted-workspace.md#a-hosted-turn) uses only managed endpoints. The policy must permit its default and every listed endpoint must have verified tools and usage. [Admission](../../apps/neuve-host/src/hosted-access.ts) checks that list and the [transport](../../apps/neuve-host/src/endpoint.ts) rechecks it at dispatch. Invalid policy leaves Chat available and grants no model access.

Ace freezes the requested settings before submission. The [review request transaction](../../packages/harness/src/request.ts) checks the [cycle's prior requests](../../packages/records-core/src/cycles.ts) for the same plan, sources, settings and routing policy before reading live capacity. The first caller binds the deployment. Later callers keep their own attribution and [share the run](0016-shared-work.md) after checking access. A server delay cannot send a second caller to another model.

The compatible route requires a pinned revision, a tool round trip, per-call usage and a tool-free structured answer. Its [computation identity](../../packages/harness/src/route.ts) changes with the deployment, returned model, capabilities or effective limits. The settings fingerprint, observations and explanation stay outside the computation key. A frozen review cannot silently move to a remapped alias.

The [usage report](../../apps/neuve-host/src/routing-usage.ts) reads the owner's channel entries and project Records. It reconciles per-call usage with cumulative totals and flags gaps. The report keeps account allowance, estimated cost and unknown cost separate. It imports no histories from other applications.

## Decision

| Route                              | Default account and kind          | Context window   | Output cap                             | Source of the numbers                                                                                                                               |
| ---------------------------------- | --------------------------------- | ---------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opus 5.5 through the Anthropic API | `anthropic`, `anthropic-api-key`  | 1,000,000 tokens | 128,000 tokens, including thinking     | Anthropic's model documentation, frozen in the [Anthropic route declaration](../../packages/harness/src/route.ts), which also holds the price table |
| GPT-6.1 Sol on the ChatGPT plan    | `chatgpt`, `chatgpt-subscription` | 475,000 tokens   | 128,000 tokens, checked after the call | The window comes from Codex's plan metadata at 500,000 with 95% usable ([model-window decision](../../process/decisions.md)). The output budget uses the cap in [OpenAI's API model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol). Both are frozen in the [OpenAI route declaration](../../packages/harness/src/route.ts) so budgeting and reuse use the same numbers. |

Compatible servers use the operator's deployment limits. A server may list a model without declaring the window allocated to this request. A short [connection test](../../apps/neuve-host/src/endpoint.ts) verifies the protocol and capabilities. The [review budget](../../packages/harness/src/budget.ts) allows at most half the window for input and reserves the full output cap. The [provider](../../packages/harness/src/pi/providers/agent-route-provider.ts) checks the assembled request and refuses a truncated reply or reported usage outside those limits.

A built-in chat's limits can change. The chat worker takes each model's window and output cap from the serving runtime's turn report, then the account's model list, then a table cited from that route's documentation in [the model limits](../../packages/harness/src/model-limits.ts), then pi-ai's entry for the same provider. For a limit still missing, the worker uses a cautious default of 128,000 context tokens or 16,384 output tokens that it logs. The worker uses the same route admission for model-list requests and inference. pi compacts against the resolved limits. Claude Code and Codex keep their own compaction.

The Anthropic route remains the default when no route is selected. The ChatGPT subscription route follows the [routing policy](../../docs/model-routing.md), which replaced the earlier ACP-first choice. The ChatGPT consumer-backend route through EVE remains removed.

Routes freeze the account's name and kind alongside the provider, model, effort, context window, output cap, price table and legacy credential reference. Anthropic consumers read the environment reference through `routeCredentialVariable`; OpenAI uses the Neuve sign-in. The [credential presence check](../../packages/harness/src/route-provider.ts) follows those separate paths. The [receipt](../../packages/harness/src/receipt.ts) names the route's account beside its credential source, usage and cost by stage, and the organisation when reported; the legacy credential fields leave the default routes once nothing reads them. No credential value is stored in a route or receipt. Later consumer migration will resolve credentials through the [runtime contract and account directory](0017-runtime-contract-and-accounts.md), whose registry selects the account's runtime.

The [default account declarations](../../packages/runtime/src/defaults.ts) name `anthropic` with an `ANTHROPIC_API_KEY` environment reference, `chatgpt` with Neuve's existing sign-in reference, and `claude` with Claude Code's default configuration reference. The [account store](../../packages/runtime/src/store/index.ts) supplies these defaults when no account file exists and owns additional accounts. Claude runtime integration uses Claude Code's own login. The [account boundary](0017-runtime-contract-and-accounts.md) requires direct API routes to refuse subscription tokens; the [subscription-token check](../../packages/harness/src/subscription-token.ts) does so before any request or token count.

This migration is additive. The Anthropic route retains `credentialVariable`, and the OpenAI route retains `credentialSource`, until their consumers migrate. Both route schemas accept older frozen routes without `account` and leave their JSON unchanged on parse. For display, the legacy `ANTHROPIC_API_KEY` reference implies `anthropic`, and `neuve-sign-in` implies `chatgpt`. A custom legacy variable implies no account.

The [run-key construction](../../packages/harness/src/config.ts) omits the account from the keyed route only when it is the default implied by that route's credential reference. Thus new requests using either default join the same completed runs as requests frozen before account metadata existed. Any other account stays in the keyed route. Stored request identity continues to compare its unchanged canonical JSON. Stage computation keys omit the account and credential. They use the provider, model, reasoning setting, and frozen context ceiling, plus `reasoningSummary` when requested on OpenAI, so equivalent accounts share stage computations within the same ceiling.

Effort defaults to `medium` and is frozen with the route when settings select another effort. One context's ceiling is half its route's window. Context and tool-result budgets are counted in tokens and follow the [review pipeline's limits](0005-harness-pipeline.md), so changing accounts does not invent a second budget policy. The [budget declarations](../../packages/harness/src/budget.ts) set eight calls in flight and the default ten-minute run lifetime.

Output caps reach the provider where supported. Where a route cannot enforce a cap, usage is checked and recorded after the call. Cost uses the route's frozen price table. Subscription cost is unknown, represented by `null`, never zero. The old 272,000-token window and the one-case byte, token and frame-time limits remain discarded.

## The Claude subscription route

The [route declarations](../../packages/harness/src/route.ts) include `ClaudeRouteConfig` in `AnyRouteConfig`. Run configurations use `RouteConfig`, which is `AnyRouteConfig`, so they admit Claude routes. Stages on them run through the [runtime contract record's stage engine](0017-runtime-contract-and-accounts.md#how-review-stages-and-coding-chats-use-it), which defines how a Claude route's turns are counted, recovered and held.

The declared route on a Claude subscription account has provider `claude`, a required account of kind `claude-subscription`, the model, effort, window and output cap, and `price: null`. It has no credential field, because the account says where the credential lives.

- **Stage key.** The route contributes `{ provider: "claude", model, reasoning }`, and the stage configuration includes the frozen context ceiling. The `claude` provider keeps its stage computations separate from the Anthropic API's. Equivalent subscription accounts share stage computations within the same ceiling.
- **Run key.** It keeps the account.
- **Agreement with the runtime.** The `claude` provider requires an account whose runtime runs its own loop and can end a turn from a tool, resume inside a turn and report usage for each message, the three capabilities the [runtime contract record](0017-runtime-contract-and-accounts.md#runtimes-that-run-their-own-loop) splits out; the direct providers require an account whose runtime doesn't run its own loop. The [stage admission branch](../../packages/harness/src/pi/stages/agent-step.ts) rejects a mismatch with `RouteRuntimeMismatch`. The same check runs at freeze time when the caller supplies the registry, through `routeOwnsLoop` in [request preparation](../../packages/harness/src/request.ts), and again when each attempt opens.
- **Direct API paths.** The route provider, token counting, provider admission, credential presence check and model descriptor each refuse a Claude route before reading a credential.
- **Window.** It must be the context window Claude Code itself uses, so that Claude Code doesn't compact before the stage reaches its ceiling at half the window.
- **Cost.** Subscription usage is recorded with `null` cost, never priced at API rates.

## Consequences

A route change can change the account charged for work. Enforce the selected deployment's limits before starting the call.
