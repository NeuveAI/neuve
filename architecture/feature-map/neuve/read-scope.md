# Read scope before starting work

An agent, or a person, asks what a piece of work touches and gets ranked source evidence, the scope the work will be judged against, and what could not be read. The first read on a branch opens the branch's review cycle, so the implementer, the reviewer and the later review all judge against the same scope.

**Parts it touches:** Command, Graph. The web app has no part in it.

## Sub-features

- **Ask a question of a revision.** One answer holds what was retrieved, how the pieces relate, the cycle's scope with citations, and its gaps.
- **Name the scope.** The read that opens the cycle can name scope files, such as an approved plan or a ticket. Uncommitted ones are copied into the cycle. The repository's own instructions file at its root is read as scope without being named. *(Command)*
- **Join the cycle.** Every later read on the branch joins the same cycle, from any worktree and at any revision, and gets the scope files as the first read held them. *(Command)*
- **See what is missing.** Scope that could not be read is a stated gap, never left out silently. *(Command)*

## How a person reaches it

- Run `neuve query --revision <commit> --question <text>` in a repository that is set up. Add `--scope <path>` for each scope file, and `--branch <name>` to read from another worktree.

## How an agent reaches it

- The same command, as the [shipped skill's scope reference](../../../apps/neuve-cli/skills/neuve/references/inner-loop-scope.md) tells it: the implementer opens with it, and the reviewer runs the same read.
- In an Ace chat that works an approved plan, the query tool Ace gives the plan's agents. It supplies the plan, the base revision and the branch.
- Where the command cannot write, as inside a sandbox, the query tool that `neuve mcp` serves.

## What shows it worked

- The answer carries the cycle's id, the scope with a citation for each source, and a list of gaps.
- A second read on the same branch carries the same cycle id and cites the same scope files.
- After a review request takes the branch's open cycle, the next read carries a new cycle id.

## Gotchas

- An answer with no scope and no gaps prints no cycle id, though the read still opened or joined the cycle.
- Only the read that opens the cycle adds scope files. A later read that names a new file gets it back as a gap, and the change belongs to the next cycle.
- A cycle closes to reads when a review request takes it, or after seven idle days. What counts as idle is [open for the owner](../../state-flows/neuve/neuve-command.md#open-for-the-owner).
- Scope text past the answer's allowance is cited without its text. Read the file at the cited lines.
- A read on a detached head with no branch named still answers, and says once that it joined no cycle.

## Flows behind it

- [The review cycle, as reads see it](../../state-flows/neuve/neuve-command.md#the-review-cycle-as-reads-see-it) for when a cycle opens and closes.
- [Scope reads](../../state-flows/neuve/neuve-command.md#scope-reads) for the answer's rules.
- [Queries and preparation commands](../../state-flows/neuve/graph-and-search.md#queries-and-preparation-commands) for what the retrieval reads.
