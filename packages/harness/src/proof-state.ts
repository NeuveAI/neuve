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
  readonly conditionId?: string | undefined;
}

/** What one requirement states about its proof, as the reading wrote it. */
export interface RequirementProof {
  readonly kinds: ReadonlyArray<ProofKind>;
  /** The proof record IDs it names. */
  readonly proof: ReadonlyArray<string>;
  readonly unavailableProof?: ReadonlyArray<string> | undefined;
  readonly agree: boolean | null;
  readonly disagreement?: ReadonlyArray<string>;
  readonly testable: boolean;
  /** Why no test can check it; empty when one can. */
  readonly untested: string;
}

/** Verify can read only text. A listing or the check itself may rule out its contents. */
export const supportsInspection = (kind: ProofKind) =>
  kind !== "screenshot" && kind !== "video";

const recordsOf = (
  requirement: RequirementProof,
  proofs: ReadonlyMap<string, NamedProof>,
  unavailable?: ReadonlySet<string>,
) =>
  requirement.proof.flatMap((id) => {
    const proof = proofs.get(id);
    if (!proof) return [];
    return [
      {
        ...proof,
        id,
        unavailable:
          !supportsInspection(proof.kind) ||
          unavailable?.has(id) ||
          requirement.unavailableProof?.includes(id),
      },
    ];
  });

/** Only an explicit reason can exempt a requirement from a test. */
export const testableRequirement = (
  requirement: Pick<RequirementProof, "testable" | "untested">,
) => requirement.testable || requirement.untested.trim() === "";

const checkRequirement = (
  requirement: RequirementProof,
  named: ReturnType<typeof recordsOf>,
  sources: ReadonlyArray<Checkpoints.SourceStatus> = [],
) => {
  const testable = testableRequirement(requirement);
  return Checkpoints.proofState({
    records: named.map((proof) => ({
      eventId: proof.id,
      kind: proof.kind,
      currency: Proofs.currencyFromDescription(proof.currency),
      conditionId: proof.conditionId,
      unavailable: proof.unavailable,
    })),
    applicable: {
      kinds: requirement.kinds,
      agree: requirement.agree,
      disagreement: requirement.disagreement,
      testable,
      untested: Checkpoints.exemptionOf(requirement),
    },
    sources,
    named: requirement.proof.length > 0,
  });
};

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
  listingTruncated = false,
  unavailable?: ReadonlySet<string>,
): {
  readonly coverage: "missing" | "shallow" | "solid";
  readonly note: string;
  readonly proofState: CheckpointState;
  readonly proofNote: string;
  readonly unavailableProof?: ReadonlyArray<string>;
} => {
  const named = recordsOf(requirement, proofs, unavailable);
  const unavailableProof = named.filter((p) => p.unavailable).map((p) => p.id);
  const reason = checkRequirement(requirement, named, sources);
  const citedOnly = Checkpoints.citesSubset(
    reason,
    requirement.proof,
    proofs,
    (p) => p.conditionId,
  );
  const proofNote = Checkpoints.stateNote(
    reason,
    citedOnly ? "cited" : listingTruncated,
  );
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
        return listingTruncated ? proofNote : "no proof record serves it";
      case "out-of-date":
        return `out of date${staleNote}${sourceNote}`;
      case "conflicting":
        return `the records disagree (${reason.kinds.join(", ")})`;
      case "proven": {
        const note = `current ${reason.kinds.join(" + ")} agree`;
        if (reason.untested === undefined) return note;
        return Checkpoints.hasOptionalTest(reason)
          ? `${note}; test optional`
          : `${note}; no test applies`;
      }
      case "thin":
        if (
          listingTruncated ||
          citedOnly ||
          reason.conditionId !== undefined ||
          reason.why === "unverified"
        )
          return proofNote;
        return reason.why === "no-test-run"
          ? "no current test run, though a test can check it"
          : reason.why === "one-kind"
            ? `one kind alone (${reason.kinds[0]})${reason.absent.length > 0 ? `; applicable ${reason.absent.join(", ")} not recorded` : ""}`
            : `applicable ${reason.absent.join(", ")} not recorded`;
    }
  })();
  return {
    coverage: Checkpoints.coverageOfState(reason.state),
    ...(unavailableProof.length ? { unavailableProof } : {}),
    note,
    proofState: reason.state,
    proofNote,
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
    readonly clippedConditionId?: string | null | undefined;
    readonly kinds: ReadonlyArray<ProofKind>;
    readonly proof: ReadonlyArray<string>;
    readonly unavailableProof?: ReadonlyArray<string>;
    /** Older readings retained only the kinds and IDs. */
    readonly agree?: boolean | null | undefined;
    readonly disagreement?: ReadonlyArray<string>;
    readonly testable?: boolean | undefined;
    /** A checkpoint on another file. Whether any copy requires a test. */
    readonly sharedTestable?: boolean | undefined;
    readonly untested?: string | undefined;
  }>;
}

/** A named record serves only its condition. An unnamed one needs the condition's exact words. */
export const servesRow = (
  proof: Pick<RowProof, "id" | "requirement" | "scopeItem">,
  row: Pick<RowBasis, "text" | "conditionId"> | RowBasis | undefined,
) =>
  row !== undefined &&
  (proof.scopeItem == null
    ? proof.requirement === row.text
    : proof.scopeItem === row.conditionId);

/** A requirement applies through the row's words or a record that serves it. */
export const requirementsForRow = (
  row: Pick<RowBasis, "text" | "conditionId">,
  requirements: RowBasis["requirements"],
  lookup: (
    id: string,
  ) => Pick<RowProof, "id" | "requirement" | "scopeItem"> | undefined,
) =>
  requirements.filter(
    (r) =>
      Checkpoints.namesCondition(r, row) ||
      r.proof.some((id) => {
        const proof = lookup(id);
        return proof !== undefined && servesRow(proof, row);
      }),
  );

/** Order for combining independent checks, from least to most support. */
export const PROOF_WEAKEST = [
  "missing",
  "out-of-date",
  "conflicting",
  "thin",
  "proven",
] as const;

/** A disagreement about a larger set cannot be assigned to just the records that remain.
 * Exact checks settle before placement. Only a narrower row can still have its own check. */
export const agreementFor = (
  requirement: Pick<
    RowBasis["requirements"][number],
    "proof" | "agree" | "disagreement"
  >,
  kept: ReadonlyArray<string>,
  confirmed?: ReadonlyArray<string>,
) => {
  if (requirement.agree === undefined || requirement.agree)
    return requirement.agree;
  const reduced = (requirement.disagreement ?? requirement.proof).some(
    (id) => id.trim() !== "" && !kept.includes(id),
  );
  if (!reduced) return requirement.agree;
  return confirmed && sameProof(kept, confirmed) ? true : null;
};

const conditionCheck = (
  proof: ReadonlyArray<string>,
  agree: false | null,
): RequirementProof => ({
  proof,
  kinds: [],
  agree,
  testable: true,
  untested: "",
});

/** A later observation may replace a stale candidate, never a record an assessment still relies on. */
const rowChecks = (
  row: RowBasis,
  proofs: ReadonlyMap<string, RowProof>,
  cited: ReadonlyArray<string> | undefined,
  confirmed?: ReadonlyArray<string>,
) => {
  const served = new Map(
    [...proofs].filter(([, proof]) => servesRow(proof, row)),
  );
  const current = [...served.keys()].filter(
    (id) => served.get(id)?.currency === "current",
  );
  const checks: RequirementProof[] = row.requirements.map((r) => {
    const proof = r.proof.filter((id) => served.has(id));
    return {
      kinds: r.kinds,
      proof,
      unavailableProof: r.unavailableProof,
      agree: agreementFor(r, proof, confirmed) ?? null,
      ...(r.disagreement && { disagreement: r.disagreement }),
      testable: r.testable ?? true,
      untested: r.untested ?? "",
    };
  });
  // When a local exemption loses to a shared test obligation, the file still
  // needs a test. It can be listed without being among the inspected citations.
  if (
    checks.length === 0 ||
    row.requirements.some((r) => r.sharedTestable && r.testable === false)
  )
    checks.push(
      conditionCheck(current.length > 0 ? current : [...served.keys()], null),
    );
  // Every requirement stands on its own proof. A separate local claim need not
  // cite another file's agreeing records for a different assertion when its own
  // check already requires the same kinds and test. Never combine the sets.
  const requiredKinds = (r: RequirementProof): ReadonlyArray<ProofKind> =>
    testableRequirement(r) ? [...r.kinds, "test-run"] : r.kinds;
  const claims = checks.filter((check, i) => {
    const r = row.requirements[i];
    if (
      !cited ||
      r?.sharedTestable === undefined ||
      r.agree !== true ||
      Checkpoints.namesCondition(r, row)
    )
      return true;
    return !checks.some(
      (other, j) =>
        j < row.requirements.length &&
        row.requirements[j]!.sharedTestable === undefined &&
        check.proof.some((id) => !other.proof.includes(id)) &&
        other.proof.some(
          (id) => cited.includes(id) && !check.proof.includes(id),
        ) &&
        requiredKinds(check).every((kind) =>
          requiredKinds(other).includes(kind),
        ),
    );
  });
  return { checks, claims, served };
};

/** Each requirement stands on its own records, including when a claim cites only some of them. */
const support = (
  checks: ReadonlyArray<RequirementProof>,
  proofs: ReadonlyMap<string, NamedProof>,
  unavailable?: ReadonlySet<string>,
) => {
  const reasons = checks.map((r) => {
    const named = recordsOf(r, proofs, unavailable);
    const reason = checkRequirement(r, named);
    return {
      ...reason,
      citedOnly: reason.state === "thin" && named.length < proofs.size,
    };
  });
  const weakest = reasons.reduce((a, b) => {
    // A local exemption cannot explain a row that also needed a test.
    if (
      a.state === "proven" &&
      b.state === "proven" &&
      a.untested !== undefined &&
      b.untested === undefined
    )
      return b;
    return PROOF_WEAKEST.indexOf(a.state) <= PROOF_WEAKEST.indexOf(b.state)
      ? a
      : b;
  });
  return { weakest, eligible: reasons.every(Checkpoints.canVerify) };
};

/** A keep can establish only the complete set of observations that was checked. */
const sameProof = (
  proof: ReadonlyArray<string>,
  checked: ReadonlyArray<string>,
) =>
  proof.length === checked.length && proof.every((id) => checked.includes(id));

export interface RowSupport {
  readonly condition: Pick<RowBasis, "text" | "conditionId">;
  /** A file without a placed requirement can still dispute a shared checkpoint. */
  readonly hasRequirement: boolean;
  readonly checks: ReadonlyArray<RequirementProof>;
  readonly records: ReadonlyMap<string, RowProof>;
}

interface Observation {
  readonly proofIds: ReadonlyArray<string>;
  readonly credited: ReadonlyArray<string>;
  readonly unavailable: ReadonlyArray<string>;
  readonly agree: boolean | null;
}

/** Agreement needs the entire set. A contradiction can be established by a subset. */
export const withObservation = <R extends RequirementProof>(
  requirement: R,
  observation?: Observation,
) => {
  if (requirement.agree === false || observation?.agree == null)
    return requirement;
  const { agree, credited } = observation;
  if (sameProof(requirement.proof, credited)) return { ...requirement, agree };
  if (!agree && credited.every((id) => requirement.proof.includes(id)))
    return { ...requirement, agree, disagreement: credited };
  return requirement;
};

export const rowProofState = (
  row: RowBasis,
  proofs: ReadonlyMap<string, RowProof>,
  cited?: ReadonlyArray<string>,
  listingTruncated = false,
  observation?: Observation,
  unavailable?: ReadonlySet<string>,
) => {
  const confirmed =
    observation?.agree && sameProof(observation.proofIds, observation.credited)
      ? observation.credited
      : undefined;
  const { checks, claims, served } = rowChecks(row, proofs, cited, confirmed);
  const required: RowSupport = {
    checks: claims,
    records: proofs,
    condition: { text: row.text, conditionId: row.conditionId },
    hasRequirement: row.requirements.length > 0,
  };
  // A contradiction can concern more records than any one assessment. Judge it
  // alongside those requirements, preserving their own missing and stale records.
  let resolved = checks;
  if (observation?.agree === false) {
    const { credited } = observation;
    if (
      credited.every(
        (id) => cited?.includes(id) && served.get(id)?.currency === "current",
      )
    )
      resolved = [...checks, conditionCheck(credited, false)];
  } else if (
    checks.length > row.requirements.length &&
    observation?.agree &&
    sufficient(required, observation)
  ) {
    resolved = checks.map((r, i) =>
      i < row.requirements.length ? r : { ...r, agree: true },
    );
  }
  const { weakest: reason } = support(
    resolved,
    served,
    unavailable ?? (observation && new Set(observation.unavailable)),
  );
  // Verify reads every observation Lane cited, including ones an assessment did not rely on.
  const proofIds = [
    ...new Set([
      ...(reason.state === "proven" ? claims : checks).flatMap((r) => r.proof),
      ...(cited ?? []).filter((id) => served.has(id)),
    ]),
  ].sort();
  return {
    row: row.row,
    state: reason.state,
    proofIds,
    proofNote: Checkpoints.stateNote(
      reason,
      reason.citedOnly ? "cited" : listingTruncated,
    ),
    available: served.size > 0,
    ...(cited === undefined ? {} : { support: required }),
  };
};

/** A requirement needs its full set. Otherwise Verify must be offered every
 * current candidate, but only the observed kinds can establish agreement. */
export const sufficient = (
  { checks, records, hasRequirement }: RowSupport,
  { proofIds, credited, unavailable }: Omit<Observation, "agree">,
) =>
  sameProof(
    proofIds,
    hasRequirement ? credited : [...credited, ...unavailable],
  ) &&
  checks.every(
    (check) =>
      (hasRequirement
        ? check.proof.every((id) => credited.includes(id))
        : sameProof(check.proof, proofIds)) &&
      checkRequirement(
        { ...check, agree: true },
        recordsOf(check, records, new Set(unavailable)),
      ).state === "proven",
  );

/** A repair turn names only facts in the reading, never an Assess answer or proof state. */
export const metProblem = (
  criterion: { readonly row: string; readonly cites: ReadonlyArray<string> },
  row: RowBasis | undefined,
  proofs: ReadonlyMap<string, RowProof>,
): string | undefined => {
  const cited = criterion.cites.flatMap((id) => {
    const proof = proofs.get(id);
    return proof === undefined ? [] : [proof];
  });
  const elsewhere = cited.filter((proof) => !servesRow(proof, row));
  if (elsewhere.length > 0)
    return `${criterion.row} cites ${elsewhere.map((p) => p.id).join(", ")}, which serve${elsewhere.length === 1 ? "s" : ""} another requirement. A row is met only on proof that serves it`;
  const stale = cited.filter((proof) => proof.currency !== "current");
  if (stale.length > 0)
    return `${criterion.row} cites ${stale.map((p) => p.id).join(", ")}, not current for this file (${stale.map((p) => p.currency ?? "unknown").join("; ")}); stale proof leaves a row at no-evidence`;
  if (row === undefined || cited.length !== criterion.cites.length)
    return `${criterion.row} cites proof not listed for this file`;
  const { checks, claims, served } = rowChecks(row, proofs, criterion.cites);
  const { weakest: reason, eligible } = support(
    claims,
    new Map(cited.map((proof) => [proof.id, proof])),
  );
  if (eligible && support(checks, served).eligible) return undefined;
  if (
    row.requirements.length === 0 &&
    (reason.state === "missing" ||
      (reason.state === "thin" && reason.why === "one-kind"))
  )
    return `${criterion.row} needs two or more kinds of proof current for this file to check; it cites ${reason.state === "missing" ? "none" : `only ${reason.kinds[0]}`}. Mark it no-evidence, or not-met only if a defect comment tied to this row shows the failure`;
  return `${criterion.row} needs citations of every applicable kind current for this file, including a test run where the behaviour can be tested. Cite these for Verify or mark it no-evidence`;
};
