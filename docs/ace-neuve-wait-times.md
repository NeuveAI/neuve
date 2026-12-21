# Where the wait is visible in Ace and Neuve

**A second Neuve command in this chat waited behind the first.** A version check took a median 0.432 s alone and 8.770 s when started a second into an ordinary query. A plain shell command stayed responsive. This is the clearest recurring delay in the sample. Its frequency in normal use and its effect on other chats are unknown.

## What the measurements cover

On 21 December 2026 the Linux lane called the Mac host's Neuve 0.3.26 through the isolate. Ace reported release 0.3.26 with unknown build commit. The repository under query was `343da349429c5aa5da52f48170a7ea49b5aa51fc` (3,613 tracked entries in the lane). Source links below describe that revision. They cannot establish which code shipped in the binary.

The dedicated browser preflight stopped at tool discovery. The session exposed neither Ace's tab tools nor Chrome DevTools MCP page listing or performance tracing. The Mac workspace launcher, state logs, Records database and local reference checkouts were outside this VM. No [compiled second workspace](development.md#validate-ace-in-a-second-workspace) could be identified or traced. The owner's workspace was left running. Browser version, machine budget, pressure and unrelated concurrent work are unknown.

## Query measurements

The initial approved-scope request took 41.539 s by the MCP tool clock. That request used a different question and transport. Its initial cache state is unknown. A separate untimed priming call preceded the timed shell series. The isolate refused the CLI's streaming option, so the endpoint below is the complete response.

```sh
neuve query --revision 343da349429c5aa5da52f48170a7ea49b5aa51fc \
  --question 'Where does revision preparation report telemetry?'
```

Measured from command dispatch to receipt of the final result with the caller's millisecond wall clock, including transport. Repeated commands ran serially. No host clock was subtracted from a caller clock.

| Workload in execution order | Elapsed seconds in run order | Results and provider bytes |
| --- | --- | --- |
| Ordinary repeats | 9.571, 9.393, 9.372 | 9 results, 14,296 bytes |
| Forced refresh then ordinary repeat | 103.765, 10.419 | 8 results, 13,952 bytes |
| Forced refresh then ordinary repeat | 103.951, 10.229 | 8 results, 13,952 bytes |

All seven completed. The five ordinary runs had a median of 9.571 s. Adding [`--refresh-cache` to rebuild the snapshot](../apps/neuve-cli/src/cli.ts#L153) cost 93.346 and 93.722 s more than the following requests. This is a controlled rebuild, not a cold Mac launch. The two pairs returned identical output within and across pairs. During the first refresh three version probes each remained pending beyond ten seconds. During the second a single probe took 74.843 s. These overlapping waits are included in the workload, not added to refresh time.

The first three replies were identical to one another but differed from the later four in retrieval. After refresh, settings appeared among the candidates and the agent route provider and plan comments test dropped out. All reported a parser warning for harness telemetry, with an additional installer warning after refresh. Each omitted four scope documents beyond the limit and flagged the oversized decisions record. This prevents treating the first group as equivalent output. Neither the reason for the change nor a naturally occurring rebuild rate is known.

### A short command behind a long one

Each row starts with a standalone `neuve --version` control. Then the query starts at zero. One second later the caller dispatches another version check and `date -u` together. Times after the control are offsets in seconds on the same timeline. All commands succeeded and all three queries matched the post-refresh response.

| Control duration | Query interval | Shell interval | Version interval | Version duration |
| --- | --- | --- | --- | --- |
| 0.484 | 0–9.724 | 1.002–1.150 | 1.002–10.020 | 9.018 |
| 0.432 | 0–9.449 | 1.002–1.136 | 1.002–9.772 | 8.770 |
| 0.425 | 0–9.404 | 1.001–1.143 | 1.001–9.676 | 8.675 |

In the middle run, 8.447 s of the version wait overlapped the query. Only 0.323 s followed it. The [isolate's command queue](../apps/neuve-host/src/isolate-server.ts#L20) holds later Neuve requests until [reply delivery releases the active request](../apps/neuve-host/src/isolate-server.ts#L102). The [host rejects a second outstanding request](../apps/neuve-host/src/isolate.ts#L1126). This explains why a command requiring no Graph search can wait while ordinary shell work proceeds. The exact enqueue and release instants were invisible. A command in an [already admitted turn can inherit its slot](../apps/neuve-host/src/isolate-neuve.ts#L42), so these waits cannot establish machine pool saturation.

The queue has a repeatable impact under overlap. Refresh has a larger measured cost but was deliberately forced. Neither establishes that removing serialization or changing cache policy is safe or worthwhile in normal use.

### What the query includes

The [isolate command handler](../apps/neuve-host/src/isolate-neuve.ts#L228) binds the lane and Git revision before asking for agent pool admission and spawning the CLI. It joins process exit and output reads. The [CLI timer](../apps/neuve-cli/src/graph-query.ts#L908) starts inside that process. The local scope read can overlap Graph inspection, although validation of an approved plan can require the read first. The CLI samples elapsed time before recording the query. Adding the two reads to that timer would count work twice.

The [Graph client](../packages/graph-client/src/index.ts#L3330) distinguishes a temporary view from a qualified prepared read. Default reuse is a request policy. It does not certify a hit. The [isolate options](../apps/neuve-host/src/isolate-neuve.ts#L73) allow refresh but omit prepared-only. The response has no admission, startup, Git, Graph, Records lock or delivery durations. All elapsed time remains unattributed within those boundaries. Identical scope timestamps across repeats describe the same cycle and cannot date fresh work. There is no evidence here of duplicate revision preparation or a failure to [share a run](../architecture/decisions/0016-shared-work.md).

## Other interactions

| Interaction | Observable boundaries in the source | Missing evidence |
| --- | --- | --- |
| Switch channel | [Gateway request duration](../apps/neuve-host/src/gateway.ts#L1096) and [transcript replay](../apps/app/src/transcript.ts#L607). A re-watch keeps the previous transcript until the live event. | No matched browser and host samples. Arrival of the first frame cannot establish usable new content. |
| Send and stream | [Live events update the transcript](../apps/app/src/transcript.ts#L661). The [host watchdog](../apps/neuve-host/src/gateway.ts#L1421) logs a tick gap over two seconds as excess over one second. | No runtime start, provider retry, throttle, first visible output, subsequent paint or input recovery samples. Short stalls can escape the watchdog. No simultaneous channel comparison. |
| Review to desk | [Receipt timing](../packages/harness/src/receipt.ts#L528) separates queue wait and run time. [Graph spans](../packages/harness/src/graph-search.ts#L665) expose index status, optional index latency and service observations. [Call telemetry](../packages/harness/src/call-telemetry.ts#L211) distinguishes send and first token. | No matching review run, Records contention log or desk trace. Parallel calls and Graph spans nest inside wall time. Neither first token nor publication establishes first usable desk paint. |

## Browser capabilities already in use

No browser samples were collected. These are source observations and criteria for ruling out unnecessary work.

- [Ace's scroll view](../packages/ui/src/components/scroll-view/scroll-view.tsx#L183) removes nodes outside its range and already sets [content-visibility](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/content-visibility) to auto on positioned rows. Browsers ignoring that Baseline 2024 declaration retain range removal. It cannot skip transcript reduction or render unmounted text for find. There is no trace showing offscreen layout dominates.
- [ResizeObserver](https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver) is widely available. [Ace observes viewport size directly](../packages/ui/src/components/scroll-view/scroll-view.tsx#L290) with no local fallback. The [desk diff header](../apps/neuve-web/packages/ui/src/neuve/review-desk/diff-file.tsx#L1210) fits once even without the observer and observes subsequent changes where supported. It uses IntersectionObserver for sticky state when native scroll-state queries are unavailable and the observer exists. No forced layout stack identifies a redundant measurement to replace.
- [Transcript page reduction](../apps/app/src/transcript.ts#L478) is synchronous. [Scheduler.yield](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield) could split a measured long task between ordered chunks, but has limited availability. An unsupported browser could keep synchronous reduction. Yielding would introduce a cancellation and ordering boundary before live events. There is no measured input delay to justify that change.

No browser experiment or production change was made. Input handling, next paint, style, layout, paint, frames and network timing remain open, as do screenshots, video and interaction checks on long histories during background work. The measurements do not support ranking frontend fixes or attributing a user-visible pause to the host.
