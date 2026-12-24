# Choose a model and check usage

[Start Ace](../README.md#aces-coding-app) and open **Settings → Usage & routing**. The local owner can also use the commands below. Adding a server leaves existing defaults alone.

## Connect a server

Choose **Servers → Connect a server**. You can also reach the server list from **Settings → Providers → Open Servers**. Use an OpenAI-compatible server that accepts Chat Completions.

1. Paste the API base URL, such as `models.example.org/v1` or `http://127.0.0.1:8080/v1`. Include the API prefix and omit `/models` and `/chat/completions`. Ace assumes HTTPS when you leave out the scheme. A server on another machine needs HTTPS, even on a private network.
2. Choose **This machine** only when all inference stays on this computer. For a server elsewhere on your tailnet, keep **Remote or gateway**. If the server requires a key, select **API key** and enter it here.
3. Choose **List models**. Ace asks that server for its [model list](https://developers.openai.com/api/reference/resources/models/methods/list). Listing sends no prompt. Pick a model or enter its exact name if the server has no list. Ace selects a single result for a new connection and lets you search long lists.
4. Check the suggested name, context window and output cap. When the server reports a window, Ace fills it in and suggests an output cap of up to 4,096 tokens. Otherwise, enter the context available to one request and an output cap that leaves room for the prompt.
5. **Testing can incur charges.** Choose **Test and save**. Once the tool check passes, open a new chat and select the model by its served name and connection name. A model without verified tool calls stays out of the agent picker. You can still route captions and recaps to it.

Use **Add model** on a saved server to connect another model at that address. Give it a distinct name and test it separately. Each name has its own keychain entry, so enter the key again if required. Existing chats keep their original deployment.

### Server settings

- [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) serves a loaded model such as Llama or Qwen. Use the served alias and the context available to one request.
- [vLLM](https://docs.vllm.ai/en/stable/serving/online_serving/) needs the model's matching chat template and [tool parser](https://docs.vllm.ai/en/stable/features/tool_calling/) for agent work.
- [Ollama](https://docs.ollama.com/api/openai-compatibility) accepts Chat Completions through its `/v1` prefix. Include the tag shown by the server.
- Servers can report a window as `max_model_len` or `context_length`. If a gateway also reports [provider limits as OpenRouter does](https://openrouter.ai/docs/guides/overview/models#top-provider-object), Ace uses the smaller window and respects the provider's output limit.
- [LiteLLM](https://docs.litellm.ai/docs/simple_proxy) accepts a gateway alias. A proxy on this machine can send data to a hosted model. Choose remote unless every upstream and [fallback](https://docs.litellm.ai/docs/proxy/reliability) stays local. Use a fixed upstream for reviews.

### Connect from the command line

Request the names and any reported token limits. Omit `details` to get just the names.

```sh
neuve ace routing discover <<'JSON'
{"baseUrl":"http://127.0.0.1:8080/v1","auth":"none","details":true}
JSON
```

**Testing can incur charges.** The host checks the context window against the server's reported limit when available. Synthetic prompts check streamed text, a tool round trip, per-call token counts and a JSON schema. The test makes up to four calls of 192 output tokens each. If reasoning consumes the allowance, it can repeat once with reasoning off. It does not measure model quality.

Replace `my-model` with the served name and set the limits for that deployment. Use `createOnly` to keep an existing connection with the same name intact.

```sh
neuve ace routing connect <<'JSON'
{"createOnly":true,"endpoint":{"id":"studio","baseUrl":"http://127.0.0.1:8080/v1","modelId":"my-model",
"location":"local","auth":"none","contextWindow":32768,"maxOutputTokens":2048}}
JSON
```

Enter keys on the host. For CLI clients, pipe `{"endpoint":{…,"auth":"key"},"key":"…"}` on standard input. Keep keys out of arguments, URLs, history and repository files. The keychain binds each key to the endpoint name and base URL. Recheck after changing the deployment, template or parser.

## Choose where work runs

To use a connected server for one chat, choose its model in the composer before the first message. This leaves the dashboard choice and the default in **General** unchanged. Once a conversation has started, open a fresh chat to change providers.

Set the default for new chats in **General**. If you remove the server that supplies the default, new chats wait for you to choose a replacement or reset the default to Automatic.

For task-specific choices, open Routing. Order your rules and preview them before saving. For example, choose a local model for recaps or move new work off a subscription when less than 20% remains. Enabling a routing default or Automatic pool supersedes the General default. With rules alone, the General default still handles unmatched chats.

Choose caption and recap destinations with the same care as the chat model. Captions can include tool arguments, status, narration and earlier labels. Recaps also use the request and final answer. These can contain code. Use local-only routing or an allowlist to keep all of them on approved deployments.

Use the name shown by `neuve ace models` to start a channel from the project directory. The chat remembers the tested deployment even if you reuse the name later.

```sh
neuve ace new --name local-work --model endpoint:studio
```

For rules, use the references from `neuve ace routing --json`. A native account has one reference across chats and reviews, such as `account:claude` with model `opus`. The chat picker can shorten the provider to `claude`. The catalog shows chat availability and review capability separately.

Preview uses your estimates without running inference. Allow room for instructions, history, attachments, tools and the reply.

```sh
neuve ace routing
neuve ace routing preview <<'JSON'
{"task":{"purpose":"implement","role":"reviewer","inputTokens":18000,"tools":true}}
JSON
```

This `jq` example enables routing and adds a recap rule. A save requires the current `version`, the complete `policy` and a unique name for every rule.

```sh
neuve ace routing --json |
  jq -e '(.models[] | select(.provider | startswith("endpoint:studio:")) |
           {provider,modelId}) as $studio |
    {version,policy:(.config.policy | .enabled = true |
      .rules = ([{name:"Local recaps",purpose:"recap",prefer:[$studio],fallback:"hold"}] + .rules))}' |
  neuve ace routing policy
```

| Setting                                              | Effect                                                                                                                                                                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `localOnly` and optional `allowedModels`             | Enforce local inference or a list of permitted model references, even for an explicit choice or a resumed chat. An empty list blocks all models.                                                                          |
| `defaultModel` and `automatic`                       | Use references from the host catalog. A reference has `provider` and `modelId`. An explicit pool never silently falls back to an unlisted host default.                                                                   |
| `rules`                                              | The first matching rule tries `prefer` in order. If none qualify, `fallback` is `hold` or `default`. A shadowed rule never runs.                                                                                          |
| `purpose`, `role`, `complexity` and `minInputTokens` | Optional conditions on a rule. Purposes are `chat`, `plan`, `implement`, `review`, `caption` and `recap`. Build agents use `implement` with `implementer` or `reviewer`. Complexity is `bounded`, `complex` or `unknown`. |
| `below`                                              | Set `model` to a catalog reference with an account and `remainingPercent` to the threshold. Only a fresh reported allowance strictly below that threshold matches.                                                        |
| `reviews`                                            | Let the same policy choose for new final reviews when routing is enabled.                                                                                                                                                 |

### How Automatic chooses

An explicit choice takes precedence over `ACE_MODEL`, which overrides Automatic for new chats. Otherwise the first matching rule decides. If no rule matches, work of unknown complexity uses the routing default when it qualifies. Other work uses the Automatic pool, falling back to the configured default when the pool has no eligible choice.

Captions, recaps and low-effort tasks count as bounded. Final reviews, build reviewers and high-effort tasks count as complex. Other tasks stay unknown. The router uses the task description supplied by Ace or Neuve without sending your prompt to another model for classification.

Ace reserves 60 output tokens for a caption and 300 for a recap. A model that requires reasoning needs another 2,000. Preview and dispatch both account for that space. If the total exceeds the model's output limit or available context, the router checks the next permitted choice.

For bounded work the pool favors eligible local models. Among the remaining candidates it prefers more available capacity when every candidate reports it, more room for a review whose size is still unknown, then lower estimated cost when all prices and both token counts are known. Your order breaks ties.

The router uses the least remaining share across applicable account and model windows reported in the last 15 minutes. A reset invalidates that observation. Missing data cannot trigger a reserve rule. To check a named account, run `neuve auth status claude --check` with its account name in place of `claude`.

### When a model becomes unavailable

Existing sessions keep their model or stop if it loses access. Start a new chat to change providers. To remove a server, clear policy references first, then run `neuve ace routing remove studio`.

A provider rejection holds the model until the reported reset or a newer allowance report. Without a reset time, the rejection expires after 15 minutes. Capacity then counts as unknown, and the provider may still reject a new request. Retry held work explicitly.

When a compatible server reports a rate limit or outage, Automatic skips that deployment for its [requested wait](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3), up to 24 hours per response. If multiple workers receive different deadlines, the latest applies, even after a restart. An open review waits on its original deployment without reserving a model call slot. For a chat on hold, try again after the wait shown in routing. Reconnecting the same deployment preserves the wait.

If a server sends incomplete tool arguments or repeats the same tool and arguments in one response, Ace and Neuve run none of those calls. A model can issue distinct calls together and repeat a call after seeing the result.

## Review a change

Until you turn on both routing and final reviews, the review desk and CLI use the review model in your settings. The worker checks its own credentials. An old sign-in failure on the host cannot stop that request. Destination restrictions still apply.

Pin an immutable deployment revision and test tools, usage and structured output. An alias alone cannot guarantee stable weights. A changed response model needs a new check. Compatible servers support effort off. Reviews requiring explicit effort need a route that supports it.

```sh
neuve review main..HEAD --route endpoint:studio
```

Ace, the desk and the CLI share a review of the same commits, plan and sources with the same settings and routing policy. Each caller gets its own request. A change in available capacity affects new work. Joining, retrying or recovering the review keeps its original deployment and rechecks access.

Input must fit half the deployment's window and leave room for the output cap. Native Claude Code and Codex keep their sign-ins and tools. If you allowlist a Claude Code alias for reviews, include the full model name it resolves to. Native Codex currently lacks the capabilities needed for final review.

## Read the report

In **Settings → Usage & routing → Usage**, choose a period and use **Filter** to narrow the report by work, workspace, model or account. Ace assigns colours in order of first use across the full history. Each model and provider pair keeps its colour when you filter, switch between tokens and cost, or start using another provider. The daily bars follow the order of the model rows, with the largest contributor at the bottom. Hover over a row or focus it to follow that model across days. Open the row to see its calls and routing decisions.

Point to a day or tap it to see its totals. With the chart focused, use the arrow keys to move between days, Home or End to jump to either end, and Escape to dismiss the details. The average includes every calendar day in the period, including today. Cost includes provider reports and estimates. A model total with `est.` includes an estimate. A `+` marks incomplete coverage. **Breakdown** shows the exact token counts, plan and unpriced usage, and gaps in the source data.

**No token count** means none of the selected records supplied a count. When only some records have counts, Ace adds the known tokens and shows how many records are incomplete. An empty reply can still incur input and cache charges when the server explicitly reports zero output. If it sends text, reasoning or a tool call while reporting zero output, Ace keeps the measured prompt tokens, marks the counts incomplete and leaves the full estimate unknown. A provider can still report a price for a call without complete counts. An explicit $0.00 price counts as priced.

The CLI reports the same usage and the separate account limits.

```sh
neuve ace routing usage
neuve ace routing limits
```

The report reads the owner's channel entries and review receipts, including captions and recaps. It flags gaps and undated totals. A review receipt replaces its stage totals. Account limits can include activity outside Ace. Other chat histories stay private.

For each native turn, Ace uses the latest running total for each model or sums individual requests. These counts replace overlapping message counts. If the provider sends both totals and requests, Ace keeps the running totals and marks the turn incomplete. The [runtime contract](../packages/runtime/src/contract.ts) keeps these counts separate because they can cover the same work.

For Claude Code and Codex chats, captions and recaps, **Plan** follows the sign-in reported by the running session. An API key or an unconfirmed sign-in without a price shows **Unpriced**. Older entries use their saved plan marker when available. Changing accounts leaves earlier usage unchanged.

For Claude Code reviews, **Plan** includes only turns where the running session confirmed plan coverage throughout the turn. Other turns, including older reviews without this evidence, stay **Unpriced**. The receipt’s `subscription` counters describe the covered share of the same tokens and calls. They include retries, so adding them to the totals would count usage twice.

Add **Input**, **Cache read**, **Cache write** and **Output** to get total tokens. Reasoning is already part of output. [OpenAI's prompt accounting](https://developers.openai.com/api/docs/guides/prompt-caching#monitor-cache-performance) includes cache hits and writes in the prompt. Ace subtracts both before showing input. [Anthropic's usage fields](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) already separate them. If a server omits cache detail, Ace treats the prompt as ordinary input for estimates. With vLLM, enable [per-request cache counts](https://docs.vllm.ai/en/stable/features/automatic_prefix_caching/) with `--enable-prompt-tokens-details` to distinguish reads. If the reported counts conflict, the chat keeps the answer and flags missing usage. Final reviews require consistent counts.

The `gaps` list contains warnings with a `message` and, when known, a `workspace` matching the usage rows. Selecting a workspace keeps its warnings and any that apply to the whole report. A missing store may have no dates, models or accounts to filter by.

Each row contains the tokens and cost for the calls it covers. A review receipt can combine several calls. When only some completed, failed or interrupted calls report tokens, Ace shows the measured calls separately. A known rate prices only those calls. The full charge remains unknown. Older receipts may lack this detail.

`neuve review show` includes the recorded attempts. In its JSON, `totals.modelCalls` counts completed calls. For a partially measured group, `completedMeasured`, `failedMeasured` or `abortedMeasured` gives the number of measured calls and their cost when known. The group's tokens already cover those calls. Claude Code reports turn totals that include retries, so their usage counts once.

In JSON, `calls` is the recorded count or `null` when a turn or an older total has no count. Sum each row's tokens and cost once.

Enter all four prices in `endpoint.rates` in USD per million tokens for `input`, `output`, `cacheRead` and `cacheWrite`. If any price is unknown, omit `rates` entirely. Use zero only for a known free rate. Subscriptions have no API price.

For chats, captions and recaps, a LiteLLM gateway identified by `x-litellm-call-id` can include a USD amount in the last stream usage object. When the [gateway includes the cost](https://github.com/BerriAI/litellm/blob/v1.113.5/litellm/litellm_core_utils/streaming_handler.py#L132-L152), Ace uses it once, even if it is zero. A generic server's `cost` field has no guaranteed currency. Otherwise Ace estimates with the rates used for that call. Reviews use the rates frozen when the run started. Cost figures can differ from invoices. Server qualification requests are outside workspace usage.

Changing rates leaves earlier calls at the price recorded when they ran. Ace adds dollar amounts before rounding for display. A chat shows a cost only when every call has a price, including captions and recaps. After a reset or compaction, the total can include calls outside the active context. Open Usage to see which calls have a price.

## Manage a deployment

For a [hosted team](hosted-workspace.md#team-model-and-git), include a permitted default and test tools and usage on every allowed endpoint. The team relies on this policy even when just one person is signed in.

Save the tested `config` from `neuve ace routing --json` as a regular file owned by root or the host user with no group or other write access. Provision each host's keys separately. Point the private `routing/policy.json` under `~/Library/Application Support/Neuve` on macOS or `~/.config/neuve` on Linux to that file.

```json
{ "version": 1, "managed": "/etc/neuve/routing.json" }
```

Protect both files with host permissions. The page becomes read-only. An unreadable or invalid managed file blocks dispatch. Enforce upstream restrictions at the gateway too. The [route and budget record](../architecture/decisions/0008-model-routes-and-budgets.md#choose-a-deployment) explains how policy changes affect retries.
