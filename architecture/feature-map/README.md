# Feature map

A feature here is an outcome for a person or an agent: something they come to Neuve to get done. Each feature has one file, written from the user's side: what the feature is, its sub-features, how a person reaches it, how an agent reaches it, what shows it worked, and its gotchas. The owner asked for the map on 5 December 2026, in the [ruling that Neuve keeps a feature map and state flows](../../process/decisions.md#reviews-and-isolates-4-december-2026), so that a regression names the feature it broke.

The map says what a user can do and see. How each feature works underneath, stage by stage, with the check that covers each rule, is in the [state flows](../state-flows/README.md). Every feature file ends with the flows behind it. When something got worse and nobody knows where, start from the [symptom table](../state-flows/README.md#from-a-symptom-to-a-feature-and-a-flow).

## Features

### Reviewing work

| Feature | The outcome |
| --- | --- |
| [Read scope before starting work](read-scope.md) | An agent or a person knows what the work touches and what it will be judged against |
| [Record proof of a change](record-proof.md) | What an implementer observed counts in the review |
| [Start a review and get review units to decide](start-a-review.md) | A commit range becomes batches of review units, each in a review lane |
| [See what a batch needs](see-what-a-batch-needs.md) | A person knows what a batch holds and what waits on them |
| [Assess a review unit and record a disposition](decide-a-review-unit.md) | A unit is decided by the one its lane names |
| [Review again after changes](review-again-after-changes.md) | Fixes get a new cycle, and nobody decides unchanged work twice |

### Building work in Ace

| Feature | The outcome |
| --- | --- |
| [Plan work and have agents build it](plan-and-build.md) | An approved plan becomes a pull request ready to merge |
| [Work with an agent in a thread](work-in-a-thread.md) | An agent works in its own work lane and asks the person when it must |

### Running Neuve

| Feature | The outcome |
| --- | --- |
| [Set Neuve up in a repository and keep it working](set-up-neuve.md) | Scope reads, proof and reviews work in the repository, on the person's account |
| [Run heavy work within the machine's capacity](run-within-capacity.md) | Many lanes run without overloading the machine, and what waits is visible |
| [See which agents did the work, and what got in their way](see-agents-work.md) | A person knows which agent sessions made which commits, and what made them hard |

[Journeys](journeys.md) follows the paths that cross features, such as from a commit to a decided review unit.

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
| Agent session | What proof, vents and commits are tied to | Nothing |
| Chat, review card | What a person and an agent write in, inside a thread; the card a review shows as in a chat | "Chat" is used in many entries, with no entry of its own |
| Sign-in, skill | What a route needs before a review runs; the instructions Neuve ships for agents | Nothing |
| Cut-off | The point where a run starts no new work | Nothing |
| Slot, grant, queued, lane build | The worker's places for jobs; a place the engine gave; waiting for one; one of the two kinds of pool work | "Queued", "lane build" and "grant" appear inside the "Held", "Pool" and "Job" entries only |

Three entries name something that is not what exists today: `neuve capacity`, a command the "Capacity" entry names; the "Agents control"; and browsers as a third kind of pool work in the "Pool" entry. The files that touch them say what exists instead.

## Keeping it true

A change that alters what a user can do, how they reach it, or what they see updates the feature's file in the same change. A feature file names commands, pages and words on the screen, and never code or tests: those are the state flows' to name. When a file and the product disagree, either the product regressed or the file drifted. Fix drift here. Report a regression to the owner, and never edit the file to match it.

The shape is the feature map of pstack's `create-verification-skill` skill, one file per user-facing feature from the user's point of view, with the entry points split for the two kinds of user Neuve has.
