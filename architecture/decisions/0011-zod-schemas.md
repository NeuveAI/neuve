# 0011: Zod schemas

## Status

Accepted.

## Context

Stored records, worker messages and public input cross version boundaries. Independent schemas for the same value drift.

## Decision

Zod is the single schema library for stored and wire types, and Effect consumes zod schemas. The duplicate Effect Schema definitions of domain types in the web backend and storage packages are removed and derived from the zod definitions.

### Reading stored data

Producer input is parsed strictly. Stored Records and cross-process messages use the shared compatible-read rule: try the strict schema, then drop a key only when at least one applicable schema rejects it as unrecognized and none declares it at that occurrence, and retry. Successful reads report newer keys dropped by retry or stripped by Zod, and preserve them on write-back. Other failures stay corrupt; integrity checks use the stored data.

The compatible reader leaves strict reads unchanged and refuses additive retry through codecs, transforming pipes, aliased union occurrences selecting different branches, or a check outside a union (a parent refinement, an intersection operand or a pipe output) choosing among its branches. Every other retry is linear: each occurrence keeps the first candidate its own schema accepts. Every refusal captures the store or file, redacted schema path, shape kind and build identities in the run log with telemetry when enabled, or on stderr outside a run. The registry test traverses real reader roots and keeps production records in full: additive fields need no new kind version; breaking changes do.

A read-modify-write restores every dropped key at its stored path with the shared preservation helper. If it cannot preserve those keys, it leaves the operation to the newer build; projection rebuilds and advisory caches leave newer data untouched.

### Store versions

Refuse pre-release stores below schema 20 without changing them. Back up supported older stores and migrate under lock. Raise the minimum writer only for breaking changes. Older compatible readers and writers preserve unknown events and jobs during listing, checks, projection rebuilds and recovery. A worker unable to handle a newer job reports that separately from a corrupt known record.

## Consequences

A writer that cannot preserve unknown stored fields must refuse the update. Producers still fail on unexpected input.
