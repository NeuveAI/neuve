import { Checkpoints, Proofs } from "@neuve/records-core";
import type { CheckpointState, ProofKind } from "@neuve/records-schema";

/**
 * Proof state, set by code. An agent names which records a requirement rests on
 * and what kinds apply; it never sets a state or a coverage word. These functions are the only
 * writers of both, over the records the requirement names, their currency for the section's file
 * and the status of the pinned sources it rests on.
 */

/** A proof record as a requirement may name it: its kind and its currency for this section's file, in `Proofs.describeCurrency`'s words. */
export interface NamedProof {
  readonly kind: ProofKind;
  readonly currency: string | undefined;
}

/** What one requirement states about its proof, as the reading wrote it. */
export interface RequirementProof {
  readonly kinds: ReadonlyArray<ProofKind>;
  /** The proof record IDs it names. */
  readonly proof: ReadonlyArray<string>;
  readonly agree: boolean;
  readonly testable: boolean;
  /** Why no test can check it; empty when one can. */
  readonly untested: string;
}

/**
 * One requirement's proof state and coverage: the state from the shared rule
 * (`Checkpoints.proofState`), the coverage word from the state, a note in a few words for the run
 * log, and `proofNote`, the reader's sentence for the same state. A requirement that names no
 * record Records holds is Missing. It is excused from a test run only by an explicit "not
 * testable" with a stated reason.
 */
export const coverageOf = (
  requirement: RequirementProof,
  proofs: ReadonlyMap<string, NamedProof>,
  sources: ReadonlyArray<Checkpoints.SourceStatus> = [],
): {
  readonly coverage: "missing" | "shallow" | "solid";
  readonly note: string;
  readonly proofState: CheckpointState;
  readonly proofNote: string;
} => {
  const named = requirement.proof.flatMap((id) => {
    const proof = proofs.get(id);
    return proof === undefined ? [] : [proof];
  });
  const testable = requirement.testable || requirement.untested.trim() === "";
  const reason = Checkpoints.proofState({
    records: named.map((proof) => ({
      kind: proof.kind,
      currency: Proofs.currencyFromDescription(proof.currency),
    })),
    applicable: {
      // Where a test can check it, a test run is among the applicable kinds.
      kinds: [
        ...new Set([
          ...requirement.kinds,
          ...(testable ? ["test-run" as const] : []),
        ]),
      ],
      agree: requirement.agree,
      testable,
      untested: testable ? undefined : requirement.untested.trim(),
    },
    sources,
    named: requirement.proof.length > 0,
  });
  const stale = named.filter((proof) => proof.currency !== "current");
  const staleNote =
    stale.length === 0
      ? ""
      : `; ${stale.length} record(s) stale for this file (${[...new Set(stale.map((proof) => (proof.currency ?? "currency unknown").replace(/^stale: /, "")))].join("; ")})`;
  const sourceNote = sources.some((status) => status !== "current")
    ? `; a pinned source ${sources.includes("changed") ? "changed" : "could not be checked"}`
    : "";
  const note = (() => {
    switch (reason.state) {
      case "missing":
        return "no proof record serves it";
      case "out-of-date":
        return `out of date${staleNote}${sourceNote}`;
      case "conflicting":
        return `the records disagree (${reason.kinds.join(", ")})`;
      case "proven":
        return `current ${reason.kinds.join(" + ")} agree${reason.untested === undefined ? "" : "; no test applies"}`;
      case "thin":
        return reason.why === "no-test-run"
          ? "no current test run, though a test can check it"
          : reason.why === "one-kind"
            ? `one kind alone (${reason.kinds[0]})${reason.absent.length > 0 ? `; applicable ${reason.absent.join(", ")} not recorded` : ""}`
            : `applicable ${reason.absent.join(", ")} not recorded`;
    }
  })();
  return {
    coverage: Checkpoints.coverageOfState(reason.state),
    note,
    proofState: reason.state,
    proofNote: Checkpoints.stateNote(reason),
  };
};

/**
 * A proof record as a row's check reads it: its kind, what its recorder says it serves (in words,
 * and as the condition id it names when it names one), and its currency for the file.
 */
export interface RowProof extends NamedProof {
  readonly id: string;
  readonly requirement: string;
  readonly scopeItem?: string | null | undefined;
}

/** A done-when row a file is judged on, and the requirements tied to it with the records they name. */
export interface RowBasis {
  readonly row: string;
  readonly text: string;
  /** The row's condition in its cycle's recorded list; absent where the cycle recorded none. */
  readonly conditionId?: string | undefined;
  readonly requirements: ReadonlyArray<{
    readonly requirement: string;
    readonly kinds: ReadonlyArray<string>;
    readonly proof: ReadonlyArray<string>;
  }>;
}

const plain = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Whether a proof record serves a row: one of the row's requirements names it, or its recorder
 * named the row as what it serves. A record that names a condition id serves the row with that id
 * and no other. A record that names none serves the row whose wording, or whose requirement's
 * wording, its own requirement repeats. Two current records that serve something else never make a
 * row met.
 */
export const servesRow = (
  proof: Pick<RowProof, "id" | "requirement" | "scopeItem">,
  row: RowBasis | undefined,
) => {
  if (row === undefined) return false;
  if (row.requirements.some((r) => r.proof.includes(proof.id))) return true;
  if (
    row.conditionId !== undefined &&
    proof.scopeItem !== undefined &&
    proof.scopeItem !== null
  )
    return proof.scopeItem === row.conditionId;
  const served = plain(proof.requirement);
  return [row.text, ...row.requirements.map((r) => r.requirement)].some(
    (text) => plain(text) === served,
  );
};

/**
 * Why a row cannot read `met` on the proof records it cites, or undefined when it can: two or more
 * kinds of proof in records current for this file, every one serving the row, covering every kind
 * its requirements name, and no stale record among them. A code reading or a test's existence never
 * makes a row met. The words go back to the reading in a repair turn.
 */
export const metProblem = (
  criterion: { readonly row: string; readonly cites: ReadonlyArray<string> },
  row: RowBasis | undefined,
  proofs: ReadonlyMap<string, RowProof>,
): string | undefined => {
  const cited = criterion.cites.flatMap((id) => {
    const proof = proofs.get(id);
    return proof === undefined ? [] : [proof];
  });
  const current = cited.filter((proof) => proof.currency === "current");
  const kinds = [...new Set(current.map((proof) => proof.kind as string))];
  const stale = cited.filter((proof) => proof.currency !== "current");
  const elsewhere = cited.filter((proof) => !servesRow(proof, row));
  if (elsewhere.length > 0)
    return `${criterion.row} cites ${elsewhere.map((p) => p.id).join(", ")}, which serve${elsewhere.length === 1 ? "s" : ""} another requirement (${elsewhere.map((p) => `"${p.requirement.slice(0, 80)}"`).join("; ")}); a row is met only on proof that serves it. The records that serve ${criterion.row} are ${servingIds(row, proofs).join(", ") || "none"}`;
  if (stale.length > 0)
    return `${criterion.row} cites ${stale.map((p) => p.id).join(", ")}, not current for this file (${stale.map((p) => p.currency ?? "unknown").join("; ")}); stale proof leaves a row at no-evidence`;
  if (kinds.length < 2)
    return `${criterion.row} is met only on two or more kinds of proof, current for this file, that agree; it cites ${kinds.length === 0 ? "none" : `only ${kinds[0]}`}. Mark it no-evidence, or not-met only if a defect comment tied to this row shows the failure`;
  const applicable = [...new Set(row?.requirements.flatMap((r) => r.kinds))];
  const absent = applicable.filter((kind) => !kinds.includes(kind));
  if (absent.length > 0)
    return `${criterion.row}'s requirements name ${absent.join(", ")} proof, which it does not cite current; mark it no-evidence unless that kind is recorded`;
  return undefined;
};

const servingIds = (
  row: RowBasis | undefined,
  proofs: ReadonlyMap<string, RowProof>,
) =>
  [...proofs.values()]
    .filter((proof) => servesRow(proof, row))
    .map((proof) => proof.id)
    .sort();

/**
 * A row's proof state from the records that serve it, by the rule `metProblem` holds a met row to:
 * Missing with none; Out of date when none of them is current for the file; otherwise, from the
 * current ones alone, Proven when citing them would let the row read met and Thin when not, as with
 * one kind alone. A record that went stale when the file changed does not weaken proof recorded
 * after the change for the same row. `proofIds` lists the records the state rests on: the current
 * ones when any serve the row, else the stale ones. It says what is recorded for the row, never
 * whether the change meets it.
 */
export const rowProofState = (
  row: RowBasis,
  proofs: ReadonlyMap<string, RowProof>,
): {
  readonly state: Extract<
    CheckpointState,
    "missing" | "out-of-date" | "thin" | "proven"
  >;
  readonly proofIds: ReadonlyArray<string>;
} => {
  const proofIds = servingIds(row, proofs);
  if (proofIds.length === 0) return { state: "missing", proofIds };
  const current = proofIds.filter(
    (id) => proofs.get(id)?.currency === "current",
  );
  if (current.length === 0) return { state: "out-of-date", proofIds };
  return {
    state:
      metProblem({ row: row.row, cites: current }, row, proofs) === undefined
        ? "proven"
        : "thin",
    proofIds: current,
  };
};

/**
 * A done-when condition's overall status across the units that show it, excluding units
 * marked `required: false`. If any counted unit reads `not-met`, the status is `not-met`.
 * It is `met` only when at least one unit counts and all counted units read `met`.
 * Otherwise it is `no-evidence`. `digest` gives the same result in the batch digest's
 * words, where a partial result reads "met on n of m units".
 */
export const conditionOverall = (
  units: ReadonlyArray<{
    readonly status: string;
    readonly required?: boolean;
  }>,
) => {
  const required = units.filter((unit) => unit.required !== false);
  const met = required.filter((unit) => unit.status === "met").length;
  const status = required.some((unit) => unit.status === "not-met")
    ? "not-met"
    : met > 0 && met === required.length
      ? "met"
      : "no-evidence";
  return {
    status,
    digest:
      status === "no-evidence" && met > 0
        ? `met on ${met} of ${required.length} units`
        : status,
  } as const;
};
