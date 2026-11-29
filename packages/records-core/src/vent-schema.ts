/**
 * The key one vent is allowed per, with the actor: the vent's reconciliation ID when it carries
 * one, otherwise its session. The prefixes keep a reconciliation ID from ever equalling a session ID.
 * `Log.earlierVent` queries the same expression, so the unique index serves it.
 */
export const VENT_KEY_SQL = `coalesce('r:' || json_extract(envelope, '$.payload.reconciliationId'), 's:' || json_extract(envelope, '$.attribution.sessionId'))`;

/** The rows the one-vent index covers, as the stored index names them. */
export const VENT_KINDS_SQL = `kind IN ('vent.recorded@1', 'vent.recorded@2')`;
