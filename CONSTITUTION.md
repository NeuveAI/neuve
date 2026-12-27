# Repository constitution

## Contextual linkage

Apply this to documentation, review records and agent explanations.

A reference must tell the reader what it refers to and why it matters where it is mentioned. Use a short descriptive link and, when needed, a brief explanation. A reader must not have to open another document merely to decode an identifier.

For example, write “the [shared-work record](architecture/decisions/0016-shared-work.md), which gives each idempotency key one run and has every other caller subscribe to it.” Do not write “see 0016.”

Keep identifiers when useful for exact lookup, paired with their meaning and a source link. Machine keys, paths, and hashes may remain exact in structured records. Explain those records in the surrounding prose. Preserve verbatim source captures; apply this rule to the authored explanation around them.

Keep the description local and short. Link to the authoritative explanation instead of duplicating it. Distinguish accepted decisions, proposals, and historical evidence.

## Repository-language neutrality

Apply this to product architecture, provider contracts, evidence, retrieval and review.

Neuve must never select, favour or exclude a repository language. Providers declare language support. Treat the observed language as data. A fixture proves only its own behaviour. [The graph serves semantic retrieval](architecture/decisions/0006-hybrid-retrieval-and-context-references.md). Keep structural and static analysis separate and explicit behind language-neutral interfaces.

Neuve-owned production code must not infer evidence eligibility or trust from a programming-language name or file-extension allowlist. Tests must prove that equivalent evidence receives equivalent treatment regardless of filename suffix, and that declared languages cross the provider boundary as data.

When the pinned GitHub Linguist lists mark a file generated, vendored or minified, record the version and matching rule, disclose the omission and retain any stricter lane the repository declares. The marking can skip a model reading. It never approves the file. The repository’s own attributes take precedence in either direction.

The [inclusion rules](packages/harness/src/linguist-lists.ts) narrow the React entry and keep `.tsx`, files under `src/` and documented control paths such as Actions workflows, root Jenkinsfile, TeamCity and Git controls. Never infer control status from a repository-specific path or folder heuristic. A changed submodule pointer blocks review. Editing inside the submodule is permitted.

## Show, don't tell

Use product language for the owner. Show connections in a rendered visual when a person would otherwise need to reconstruct them from prose. Use a table for comparisons, a flow for transitions and a concrete example for an abstract rule. Label uncertainty, alternatives and the exact decision. Check that the result renders and is readable and accessible. Keep a simple fact in words and handovers and internal records brief. See [the explanation skill](.agents/skills/explain-from-first-principles/SKILL.md) for examples.
