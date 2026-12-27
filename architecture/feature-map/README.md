# Feature map

Neuve helps people and agents turn intent into verifiable work. A reviewer should see what changed, why, who decided it and what remains unresolved without reconstructing the work. The [vocabulary](../../vocabulary.md) defines the terms used here.

Start with a user outcome below. The [state flows](../state-flows/README.md) identify its stages and checks. The [symptom table](../state-flows/README.md#from-a-symptom-to-a-feature-and-a-flow) connects a regression to the relevant flow.

## Features

The features are grouped by product: Neuve, the code-review tool, and Ace, the coding app Neuve ships. A feature that crosses both lives with the product whose user gets the outcome, says so at its top, and is linked from the other.

### Neuve

Each Neuve feature is tagged with the parts of Neuve it touches: the **command** (`apps/neuve-cli`), the **web app** (`apps/neuve-web`: the review desk and batch overview) and **Graph** (`apps/neuve-graph`, through `packages/graph-client`). A feature's file repeats its tags at the top, and tags a sub-feature that touches fewer parts.

| Feature | The outcome | Command | Web app | Graph |
| --- | --- | --- | --- | --- |
| **Reviewing work** | | | | |
| [Read scope before starting work](neuve/read-scope.md) | An agent or a person knows what the work touches and what it will be judged against | Yes | | Yes |
| [Record proof of a change](neuve/record-proof.md) | What an implementer observed counts in the review | Yes | Yes | |
| [Start a review and get review units to decide](neuve/start-a-review.md) | A commit range becomes batches of review units, each in a review lane | Yes | Yes | Yes |
| [See what a batch needs](neuve/see-what-a-batch-needs.md) | A person sees what waits on them and can find a unit by title or file path | Yes | Yes | |
| [Assess a review unit and record a disposition](neuve/decide-a-review-unit.md) | A unit is decided by the one its lane names | Yes | Yes | |
| [Review again after changes](neuve/review-again-after-changes.md) | Fixes get a new cycle, and a person is not asked again about unchanged work without a reason | Yes | Yes | |
| **Running Neuve** | | | | |
| [Set Neuve up in a repository and keep it working](neuve/set-up-neuve.md) | Scope reads, proof and reviews work in the repository, on the person's account | Yes | Yes | Yes |
| [Run heavy work within the machine's capacity](neuve/run-within-capacity.md) (crosses into Ace) | Many lanes run without overloading the machine, and what waits is visible | Yes | | Yes |
| [See which agents did the work, and what got in their way](neuve/see-agents-work.md) | A person knows which agent sessions made which commits, and what made them hard | Yes | | |

Every Neuve feature touches at least one of the three parts. Underneath, all of them also rest on Records and the harness, which are not parts a user reaches and carry no tag.

### Ace

| Feature | The outcome |
| --- | --- |
| [Work together in a hosted workspace](ace/hosted-workspace.md) (crosses into Neuve) | Teammates return to the same conversation and work keeps running on the team's server |
| [Plan work and have agents build it](ace/plan-and-build.md) (crosses into Neuve) | Agents land work on the plan's branch for review |
| [Work with an agent in a thread](ace/work-in-a-thread.md) | An agent works in its own work lane and asks the person when it must |
| [Manage worktrees and sandboxes](ace/manage-sandboxes.md) | Find a chat's work on disk, choose folders, budget sandbox space and clean up from Settings or the main chat |

[Journeys](journeys.md) follows the paths that cross features, and marks the ones that cross both products.

## What is not a feature

- **What happens between a commit and a decided unit**: commit-time preparation, the review pipeline's stages, the worker and its jobs. It is nobody's outcome on its own. The journeys name it and the state flows tell it.
- **The maintainers' own commands**, such as `neuve records`, which the shipped skill sets aside. The flows they belong to name them, along with the preparation commands `neuve relations prepare` and `neuve hybrid prepare`.

## Words the vocabulary lacks

The feature files use the [product vocabulary](../../vocabulary.md)'s terms. These words appear in them because the product or the shipped skill uses them, and the vocabulary has no entry for them. The files define none of them. They are the owner's to settle.

| Word | Where it is used | What the vocabulary has |
| --- | --- | --- |
| Proof | The `neuve proof` commands, the skill, the desk's proof state | Used in the text of other entries, with no entry of its own |
| Receipt | What `neuve review show` prints for a run | Nothing |
| Route | What a review runs on, chosen at setup | Nothing |
| Account, runtime | What a chat or a route names, and what runs it | Nothing, though "Runtime" titles a section |
| Capture | Recording agent sessions through hooks | Nothing |
| Store | Where a repository's records are kept | Nothing |
| Worker | What takes a repository's jobs | "Job" and "Engine" have entries; the worker has none |
| Vent | What an agent records about a hard session | Nothing |
| Reviews list | The desk's first page | Nothing |
| Follow-on run | The run that takes up what a cut-off left | Nothing |
| Path scope, channel | A plan's part with its own implementer; where Ace's chats live | Used in the text of other entries, with no entries of their own |
| Live canvas | The interface an agent builds beside a chat, named by its own title on screen | Nothing |
| Hosted workspace | The [hosted workspace guide](../../docs/hosted-workspace.md) | The Sandbox entry covers where tools run |
| Agent session | What proof, vents and commits are tied to | Nothing |
| Chat, review card | What a person and an agent write in, inside a thread; the card a review shows as in a chat | "Chat" is used in many entries, with no entry of its own |
| Sign-in, skill | What a route needs before a review runs; the instructions Neuve ships for agents | Nothing |
| Cut-off | The point where a run starts no new work | Nothing |
| Slot, grant, queued, lane build | The worker's places for jobs; a place the engine gave; waiting for one; one of the two kinds of pool work | "Queued", "lane build" and "grant" appear inside the "Held", "Pool" and "Job" entries only |

Three entries name something that is not what exists today: `neuve capacity`, a command the "Capacity" entry names; the "Agents control"; and browsers as a third kind of pool work in the "Pool" entry. The files that touch them say what exists instead.

## Keeping it true

A change that alters what a user can do, how they reach it, or what they see updates the feature's file in the same change. A feature file names commands, pages and words on the screen, and never code or tests: those are the state flows' to name. When a file and the product disagree, either the product regressed or the file drifted. Fix drift here. Report a regression to the owner, and never edit the file to match it.

## Review quality

Judge automation by correctness, especially later regressions and reopened decisions. Preserve any mandatory human review required by the team's policy or applicable regulation. Count movement toward automation and back toward human review, including whether people take up human-suggested work and what they decide. Silence alone says nothing about quality.

For both people and agents, measure the reviewer's tax in repeated work and in wrong or missing attribution. Cite useful findings on the right lines for the reader who needs them. Surface supported uncertainty with its evidence. Shared context may inform several units without asking anyone to decide it twice. Compare against human reviews, judge additional findings on their evidence, and use attribution errors to improve retrieval and evaluation.

Count one correction per defect, keeping every report, author and link to the affected units and their context across branches and patches. A patch fixing two defects counts twice. Aggregate by review cycle and track inner-loop corrections separately. Use Git and linked issues to trace outcomes. Matching reports across regrouped units remains open.

Compare quality with total input and output tokens, reported separately, including retrieval, briefings, checks and retries. Timing by repository and checkout helps diagnose delays. Estimated time saved is unreliable as a quality measure.
