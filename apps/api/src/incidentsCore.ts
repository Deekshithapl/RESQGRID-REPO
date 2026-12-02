import { query, type Db } from './db.js';
import { assessIncident, levelFromScore, type Assessment, type IncidentType, type Level, type WeatherSnapshot } from './scoring.js';
import { notifyRole } from './notify.js';

const LEVEL_RANK: Record<Level, number> = { Critical: 0, High: 1, Moderate: 2, Low: 3 };
export const OPEN_SQL = `('Resolved','Closed','Rejected')`;

/** Columns visible to every signed-in user. `$1` must be the current user's id (used for the `mine` flag). */
export const PUBLIC_COLS = `i.id,i.title,i.description,i.incident_type AS "incidentType",i.status,i.urgency,i.people_affected AS "peopleAffected",
 i.location_label AS "locationLabel",i.lat,i.lon,i.source_mode AS "sourceMode",i.verified,i.verification_status AS "verificationStatus",
 i.priority_score AS "priorityScore",i.priority_level AS "priorityLevel",i.priority_override AS "priorityOverride",
 i.confidence,i.confidence_label AS "confidenceLabel",i.review_status AS "reviewStatus",
 i.created_at AS "createdAt",i.reported_at AS "reportedAt",i.updated_at AS "updatedAt",i.possible_duplicate_of AS "possibleDuplicateOf",
 (i.reporter_id = $1) AS mine,
 (SELECT COUNT(*)::int FROM incident_observations o WHERE o.incident_id=i.id AND o.kind IN ('confirm','independent_observation')) AS confirmations,
 (SELECT COUNT(*)::int FROM incident_observations o WHERE o.incident_id=i.id AND o.kind='wrong_location') AS disputes,
 (SELECT COUNT(*)::int FROM incident_evidence e WHERE e.incident_id=i.id) AS "evidenceCount"`;
export const COORDINATOR_COLS = `${PUBLIC_COLS},i.priority_factors AS "priorityFactors",i.confidence_reasons AS "confidenceReasons",i.missing_info AS "missingInfo",
 i.ai_summary AS "aiSummary",i.ai_mode AS "aiMode",i.review_note AS "reviewNote",i.reviewed_at AS "reviewedAt",i.people_verified AS "peopleVerified",i.assessed_at AS "assessedAt",
 i.weather AS weather,(SELECT u.name FROM users u WHERE u.id=i.reporter_id) AS "reporterName"`;

export async function logVerification(db: Db, e: { incidentId: string; actorId?: string | null; actorRole?: string; event: string; from?: string | null; to?: string | null; note?: string | null }) {
  await query(`INSERT INTO verification_events (incident_id,actor_id,actor_role,event,from_status,to_status,note) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.incidentId, e.actorId ?? null, e.actorRole ?? 'system', e.event, e.from ?? null, e.to ?? null, e.note ?? null], db);
}

/** Put a reviewed incident back in the coordinator queue because new information arrived. */
export async function flagForReview(db: Db, incidentId: string) {
  await query(`UPDATE incidents SET review_status='Needs review', updated_at=NOW() WHERE id=$1 AND review_status='Reviewed'`, [incidentId], db);
}

/**
 * Recalculate priority, confidence and missing-information warnings from the data we currently hold.
 * Called whenever new information arrives (observation, evidence, nearby report, coordinator edit).
 */
export async function reassessIncident(db: Db, incidentId: string, reason: string, opts: { weather?: WeatherSnapshot } = {}): Promise<{ assessment: Assessment; changed: boolean } | null> {
  const rows = await query<any>(
    `SELECT id,incident_type AS type,urgency,people_affected AS "peopleAffected",description,location_label AS "locationLabel",lat,lon,
            verification_status AS "verificationStatus",reporter_id AS "reporterId",priority_level AS "prevLevel",priority_score AS "prevScore",
            confidence AS "prevConfidence",weather,weather_at AS "weatherAt",people_verified AS "peopleVerified",possible_duplicate_of AS dup
     FROM incidents WHERE id=$1`, [incidentId], db);
  const inc = rows[0];
  if (!inc) return null;

  let weather: WeatherSnapshot = null;
  if (opts.weather) weather = opts.weather;
  else if (inc.weather && inc.weatherAt && Date.now() - new Date(inc.weatherAt).getTime() < 6 * 3_600_000) weather = inc.weather;

  const nearby = (await query<any>(
    `SELECT i.id,i.incident_type AS type,i.reporter_id AS "reporterId",
            ST_Distance(i.geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography)/1000.0 AS "distanceKm"
     FROM incidents i
     WHERE i.id<>$1 AND i.status NOT IN ${OPEN_SQL}
       AND ST_DWithin(i.geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography, 2000)`, [incidentId, inc.lat, inc.lon], db))
    .map(n => ({ distanceKm: Number(n.distanceKm), type: n.type, reporterId: n.reporterId as string | null }));
  const observations = (await query<any>(`SELECT kind,user_id AS "userId",distance_km AS "distanceKm" FROM incident_observations WHERE incident_id=$1`, [incidentId], db))
    .map(o => ({ kind: o.kind as string, userId: o.userId as string, distanceKm: o.distanceKm === null ? null : Number(o.distanceKm) }));
  const evidenceCount = (await query<any>(`SELECT COUNT(*)::int AS c FROM incident_evidence WHERE incident_id=$1`, [incidentId], db))[0].c as number;

  const assessment = assessIncident({
    incident: { type: inc.type as IncidentType, urgency: inc.urgency, peopleAffected: inc.peopleAffected, description: inc.description, locationLabel: inc.locationLabel, lat: inc.lat, lon: inc.lon, verificationStatus: inc.verificationStatus },
    reporterId: inc.reporterId, nearby, observations, evidenceCount, weather, peopleVerified: inc.peopleVerified, possibleDuplicate: Boolean(inc.dup)
  });

  await query(
    `UPDATE incidents SET priority_score=$2,priority_level=$3,confidence=$4,confidence_label=$5,priority_factors=$6::jsonb,
            confidence_reasons=$7::jsonb,missing_info=$8::jsonb,assessed_at=NOW(),updated_at=NOW(),
            weather=COALESCE($9::jsonb,weather),weather_at=CASE WHEN $9::jsonb IS NULL THEN weather_at ELSE NOW() END
     WHERE id=$1`,
    [incidentId, assessment.score, assessment.level, assessment.confidence.score, assessment.confidence.label,
      JSON.stringify(assessment.factors), JSON.stringify(assessment.confidence.reasons), JSON.stringify(assessment.missingInfo),
      opts.weather ? JSON.stringify(opts.weather) : null], db);

  const changed = inc.prevScore === null || inc.prevScore !== assessment.score || inc.prevLevel !== assessment.level || inc.prevConfidence !== assessment.confidence.score;
  if (changed) {
    await query(`INSERT INTO incident_assessments (incident_id,score,level,confidence,factors,missing_info,reason) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)`,
      [incidentId, assessment.score, assessment.level, assessment.confidence.score, JSON.stringify(assessment.factors), JSON.stringify(assessment.missingInfo), reason], db);
    const escalated = inc.prevLevel && LEVEL_RANK[assessment.level] < LEVEL_RANK[inc.prevLevel as Level];
    if (escalated && (assessment.level === 'Critical' || assessment.level === 'High')) {
      await notifyRole(db, 'coordinator', { type: 'priority_changed', title: `Priority raised to ${assessment.level}`, body: `${reason}. Please review the incident.`, incidentId, dedupeKey: `priority:${incidentId}:${assessment.level}` });
    }
  }
  return { assessment, changed };
}

/** Reassess other open incidents near a point (a new nearby report changes their concentration factor). */
export async function reassessNeighbours(db: Db, incidentId: string, lat: number, lon: number, reason: string) {
  const near = await query<any>(
    `SELECT id FROM incidents WHERE id<>$1 AND status NOT IN ${OPEN_SQL}
       AND ST_DWithin(geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography, 2000) ORDER BY created_at DESC LIMIT 10`, [incidentId, lat, lon], db);
  for (const n of near) await reassessIncident(db, n.id, reason);
}

export { levelFromScore };
