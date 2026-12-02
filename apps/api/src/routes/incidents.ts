import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { analyzeReport } from '../ai.js';
import { generateRecommendations, getPlanView, ensureNeeds, releaseAllForIncident } from '../allocationsCore.js';
import { requireRole, type AuthUser } from '../auth.js';
import { pool, query, withTx, type Db } from '../db.js';
import { HttpError, h, idParam, parse } from '../http.js';
import { COORDINATOR_COLS, OPEN_SQL, PUBLIC_COLS, flagForReview, logVerification, reassessIncident, reassessNeighbours } from '../incidentsCore.js';
import { getWeatherSummary } from '../live.js';
import { notify, notifyProvider, notifyRole } from '../notify.js';
import { INCIDENT_TYPES, RESOURCE_TYPES, LEVELS, defaultNeeds, detectClusters, effectiveLevel, haversineKm, type IncidentType, type Level } from '../scoring.js';

export const incidentsRouter = Router();
const lim = (limit: number, windowMs = 60_000) => rateLimit({ windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many requests. Please slow down.' } });
const coordinatorOnly = requireRole('coordinator');
const db = pool as unknown as Db;

/* ---------------------------------------------------------------- helpers */
const OWNER_HIDDEN = ['reporterName', 'weather', 'aiMode', 'assessedAt', 'peopleVerified'];
const COMMUNITY_HIDDEN = [...OWNER_HIDDEN, 'priorityFactors', 'confidenceReasons', 'missingInfo', 'aiSummary', 'reviewNote', 'reviewedAt'];
function redact(row: any, user: AuthUser) {
  if (user.role === 'coordinator') return row;
  for (const k of row.mine ? OWNER_HIDDEN : COMMUNITY_HIDDEN) delete row[k];
  return row;
}
async function fetchIncident(id: string, user: AuthUser) {
  const rows = await query<any>(`SELECT ${COORDINATOR_COLS} FROM incidents i WHERE i.id=$2`, [user.id, id]);
  const row = rows[0];
  if (!row || (user.role !== 'coordinator' && row.status === 'Rejected' && !row.mine)) throw new HttpError(404, 'Incident not found.');
  return redact(row, user);
}
const firstName = (n: string) => (n || 'Community member').split(/\s+/)[0];
const shortRef = (id: string) => `RQ-${id.slice(0, 6).toUpperCase()}`;

/* ---------------------------------------------------------------- AI-assisted understanding */
incidentsRouter.post('/incidents/analyze', lim(20), h(async (req, res) => {
  const { description } = parse(z.object({ description: z.string().trim().min(10).max(5000) }), req.body);
  res.json({ analysis: await analyzeReport(description) });
}));

/* ---------------------------------------------------------------- list */
incidentsRouter.get('/incidents', h(async (req, res) => {
  const user = req.user!;
  const scope = String(req.query.scope || 'open');
  const where = scope === 'mine' ? `i.reporter_id=$1`
    : scope === 'all' && user.role === 'coordinator' ? 'TRUE'
    : user.role === 'coordinator' ? `i.status NOT IN ${OPEN_SQL}`
    : `(i.status NOT IN ${OPEN_SQL} OR i.reporter_id=$1)`;
  const cols = user.role === 'coordinator' ? COORDINATOR_COLS : PUBLIC_COLS;
  const rows = await query<any>(`SELECT ${cols} FROM incidents i WHERE ${where} ORDER BY i.created_at DESC LIMIT 500`, [user.id]);
  res.json({ items: rows.map(r => redact(r, user)), lastUpdated: new Date().toISOString() });
}));

/* ---------------------------------------------------------------- submit */
const incidentSchema = z.object({
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(5000).optional().default(''),
  incidentType: z.enum(INCIDENT_TYPES),
  urgency: z.number().int().min(1).max(10),
  peopleAffected: z.number().int().min(0).max(100000),
  locationLabel: z.string().trim().min(2).max(250),
  lat: z.number().min(6).max(37),
  lon: z.number().min(68).max(98),
  clientRef: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),   // idempotency key generated on the device
  reportedAt: z.string().datetime().optional()                          // when an offline report was written
});

incidentsRouter.post('/incidents', lim(30), h(async (req, res) => {
  const user = req.user!;
  const input = parse(incidentSchema, req.body);

  if (input.clientRef) {   // duplicate-submission prevention (offline queue retries, double taps)
    const existing = (await query<any>(`SELECT id FROM incidents WHERE reporter_id=$1 AND client_ref=$2`, [user.id, input.clientRef]))[0];
    if (existing) return res.status(200).json({ incident: await fetchIncident(existing.id, user), duplicateSubmission: true });
  }

  const [analysis, weather] = await Promise.all([analyzeReport(input.description), getWeatherSummary(input.lat, input.lon)]);
  let reportedAt = new Date();
  if (input.reportedAt) { const t = new Date(input.reportedAt).getTime(), now = Date.now(); if (t <= now + 300_000 && t >= now - 7 * 86_400_000) reportedAt = new Date(t); }

  const created = await withTx(async tx => {
    const dup = (await query<any>(
      `SELECT i.id FROM incidents i WHERE i.incident_type=$1 AND i.status NOT IN ${OPEN_SQL} AND i.created_at > NOW() - INTERVAL '3 hours'
         AND ST_DWithin(i.geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography, 300)
       ORDER BY ST_Distance(i.geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography) LIMIT 1`, [input.incidentType, input.lat, input.lon], tx))[0];
    const ins = (await query<any>(
      `INSERT INTO incidents (title,description,incident_type,urgency,people_affected,location_label,lat,lon,source_mode,reporter_id,client_ref,reported_at,ai_summary,ai_mode,possible_duplicate_of)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15)
       ON CONFLICT (reporter_id, client_ref) WHERE client_ref IS NOT NULL DO NOTHING RETURNING id`,
      [input.title, input.description, input.incidentType, input.urgency, input.peopleAffected, input.locationLabel, input.lat, input.lon,
        user.role === 'provider' ? 'PROVIDER_REPORTED' : 'USER_REPORTED', user.id, input.clientRef ?? null, reportedAt.toISOString(), JSON.stringify(analysis), analysis.mode, dup?.id ?? null], tx))[0];
    if (!ins) return null;
    const id = ins.id as string;

    for (const n of defaultNeeds(input.incidentType, input.peopleAffected))
      await query(`INSERT INTO incident_needs (incident_id,resource_type,quantity_needed,source) VALUES ($1,$2,$3,'ESTIMATE')`, [id, n.resourceType, n.quantity], tx);
    await logVerification(tx, { incidentId: id, actorId: user.id, actorRole: user.role, event: 'submitted', to: 'Unverified', note: input.clientRef ? 'Submitted (synchronised from the device queue if it was written offline).' : 'Report submitted.' });
    const result = await reassessIncident(tx, id, 'Initial assessment', { weather });
    const level = result!.assessment.level;

    await notify(tx, { userId: user.id, type: 'report_submitted', title: 'Report submitted: awaiting verification', incidentId: id, dedupeKey: `submitted:${id}`,
      body: `Your report "${input.title}" (ref ${shortRef(id)}) was received. It stays unverified until a coordinator reviews it. This does not dispatch emergency services; in immediate danger call 112.` });
    await notifyRole(tx, 'coordinator', { type: level === 'Critical' || level === 'High' ? 'high_priority_report' : 'report_awaiting_review', incidentId: id, dedupeKey: `new:${id}`,
      title: level === 'Critical' || level === 'High' ? `New ${level.toLowerCase()}-priority report` : 'New report awaiting review',
      body: `${input.incidentType} at ${input.locationLabel}. Reported urgency ${input.urgency}/10, ${input.peopleAffected} people (unverified).${dup ? ' May duplicate an existing report.' : ''}` });
    const near = (await query<any>(`SELECT COUNT(*)::int AS c FROM incidents WHERE incident_type=$1 AND status NOT IN ${OPEN_SQL} AND ST_DWithin(geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography, 1500)`, [input.incidentType, input.lat, input.lon], tx))[0].c as number;
    if (near >= 3) await notifyRole(tx, 'coordinator', { type: 'cluster', incidentId: id, title: 'Multiple reports from one area',
      body: `${near} open ${input.incidentType.toLowerCase()} reports are within 1.5 km of ${input.locationLabel}. Review them as a possible single incident.`,
      dedupeKey: `cluster:${input.incidentType}:${Math.round(input.lat * 100)}:${Math.round(input.lon * 100)}:${new Date().toISOString().slice(0, 10)}` });
    return { id, dup: dup?.id ?? null };
  });

  if (!created) {  // lost a race with an identical retry
    const existing = (await query<any>(`SELECT id FROM incidents WHERE reporter_id=$1 AND client_ref=$2`, [user.id, input.clientRef]))[0];
    return res.status(200).json({ incident: await fetchIncident(existing.id, user), duplicateSubmission: true });
  }
  try { await reassessNeighbours(db, created.id, input.lat, input.lon, 'A new nearby report was submitted'); } catch (e) { console.warn('neighbour reassessment failed', e); }
  res.status(201).json({ incident: await fetchIncident(created.id, user), analysis, possibleDuplicateOf: created.dup, duplicateSubmission: false });
}));

/* ---------------------------------------------------------------- my reports (citizen status view) */
incidentsRouter.get('/my/reports', h(async (req, res) => {
  const user = req.user!;
  const rows = (await query<any>(`SELECT ${COORDINATOR_COLS} FROM incidents i WHERE i.reporter_id=$1 ORDER BY i.created_at DESC LIMIT 100`, [user.id])).map(r => redact(r, user));
  const ids = rows.map(r => r.id);
  const allocations = ids.length ? await query<any>(
    `SELECT a.id,a.incident_id AS "incidentId",r.resource_type AS "resourceType",a.quantity,a.status,p.name AS "providerName",(a.rationale->>'etaMinutes')::numeric AS "etaMinutes",(a.rationale->>'distanceKm')::numeric AS "distanceKm",a.updated_at AS "updatedAt"
     FROM allocations a JOIN resources r ON r.id=a.resource_id JOIN providers p ON p.id=r.provider_id WHERE a.incident_id=ANY($1::uuid[]) AND a.status NOT IN ('Recommended','Rejected') ORDER BY a.created_at`, [ids]) : [];
  const events = ids.length ? await query<any>(
    `SELECT incident_id AS "incidentId",event,from_status AS "fromStatus",to_status AS "toStatus",actor_role AS "actorRole",note,created_at AS "createdAt" FROM verification_events WHERE incident_id=ANY($1::uuid[]) ORDER BY created_at`, [ids]) : [];
  res.json({ items: rows.map(r => ({
    ...r,
    allocations: allocations.filter(a => a.incidentId === r.id).map(a => ({ ...a, etaMinutes: a.etaMinutes === null ? null : Number(a.etaMinutes), distanceKm: a.distanceKm === null ? null : Number(a.distanceKm) })),
    history: events.filter(e => e.incidentId === r.id).map(e => ({ ...e, note: e.actorRole === 'coordinator' ? e.note : null }))
  })) });
}));

/* ---------------------------------------------------------------- clusters (coordinator) */
incidentsRouter.get('/clusters', coordinatorOnly, h(async (_req, res) => {
  const rows = await query<any>(`SELECT id,incident_type AS type,lat,lon,reporter_id AS "reporterId",priority_score AS "priorityScore" FROM incidents WHERE status NOT IN ${OPEN_SQL} AND verification_status<>'Rejected'`);
  res.json({ items: detectClusters(rows, 1.5, 2), note: 'Possible clusters of same-type open reports within 1.5 km, for coordinator review. They are not confirmed single incidents.' });
}));

/* ---------------------------------------------------------------- detail */
incidentsRouter.get('/incidents/:id', h(async (req, res) => {
  const user = req.user!, id = idParam(req);
  const incident = await fetchIncident(id, user);
  const isCoord = user.role === 'coordinator', mine = incident.mine as boolean;
  const observations = (await query<any>(
    `SELECT o.id,o.kind,o.note,o.distance_km AS "distanceKm",o.created_at AS "createdAt",u.name AS author,(o.user_id=$2) AS mine
     FROM incident_observations o JOIN users u ON u.id=o.user_id WHERE o.incident_id=$1 ORDER BY o.created_at`, [id, user.id]))
    .map(o => ({ ...o, author: isCoord ? o.author : firstName(o.author), distanceKm: o.distanceKm === null ? null : Number(o.distanceKm) }));
  const history = (await query<any>(`SELECT id,event,from_status AS "fromStatus",to_status AS "toStatus",actor_role AS "actorRole",note,created_at AS "createdAt" FROM verification_events WHERE incident_id=$1 ORDER BY created_at`, [id]))
    .map(e => ({ ...e, note: isCoord || (mine && e.actorRole === 'coordinator') ? e.note : null }));
  const evidence = await query<any>(`SELECT id,mime,size_bytes AS size,created_at AS "createdAt",(uploaded_by=$2) AS mine FROM incident_evidence WHERE incident_id=$1 ${isCoord || mine ? '' : 'AND uploaded_by=$2'} ORDER BY created_at`, [id, user.id]);
  const out: any = { incident, observations, history, evidence };
  if (isCoord) {
    out.assessments = await query<any>(`SELECT id,score,level,confidence,factors,missing_info AS "missingInfo",reason,created_at AS "createdAt" FROM incident_assessments WHERE incident_id=$1 ORDER BY created_at DESC LIMIT 30`, [id]);
    out.plan = await getPlanView(db, id);
    if (incident.possibleDuplicateOf) out.possibleDuplicate = (await query<any>(`SELECT id,title,status,location_label AS "locationLabel" FROM incidents WHERE id=$1`, [incident.possibleDuplicateOf]))[0] ?? null;
  }
  res.json(out);
}));

/* ---------------------------------------------------------------- community verification */
const obsSchema = z.object({
  kind: z.enum(['confirm', 'independent_observation', 'wrong_location', 'update']),
  note: z.string().trim().max(1000).optional().default(''),
  lat: z.number().min(6).max(37).optional(), lon: z.number().min(68).max(98).optional()
});
incidentsRouter.post('/incidents/:id/observations', lim(30), h(async (req, res) => {
  const user = req.user!, id = idParam(req);
  const body = parse(obsSchema, req.body);
  if (body.kind === 'update' && body.note.length < 5) throw new HttpError(400, 'Please describe the update (at least 5 characters).');
  if (body.kind === 'independent_observation' && body.note.length < 5) throw new HttpError(400, 'Please describe what you observed.');
  const out = await withTx(async tx => {
    const inc = (await query<any>(`SELECT id,title,reporter_id AS "reporterId",status,lat,lon FROM incidents WHERE id=$1 FOR UPDATE`, [id], tx))[0];
    if (!inc || (inc.status === 'Rejected' && user.role !== 'coordinator')) throw new HttpError(404, 'Incident not found.');
    if (['Resolved', 'Closed', 'Rejected'].includes(inc.status)) throw new HttpError(409, 'This incident is no longer open.');
    if (body.kind !== 'update' && inc.reporterId === user.id) throw new HttpError(400, 'You cannot confirm or dispute your own report. Add an update instead.');
    const distance = body.lat !== undefined && body.lon !== undefined ? Math.round(haversineKm(inc.lat, inc.lon, body.lat, body.lon) * 100) / 100 : null;
    const ins = (await query<any>(`INSERT INTO incident_observations (incident_id,user_id,kind,note,lat,lon,distance_km) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [id, user.id, body.kind, body.note, body.lat ?? null, body.lon ?? null, distance], tx).catch((e: any) => {
        if (e?.code === '23505') throw new HttpError(409, 'You have already submitted this type of observation for this incident.');
        throw e;
      }))[0];
    await flagForReview(tx, id);
    const label = { confirm: 'confirmed the incident', independent_observation: 'submitted an independent observation', wrong_location: 'reported the location as incorrect', update: 'added an update' }[body.kind];
    await logVerification(tx, { incidentId: id, actorId: user.id, actorRole: user.role, event: `community_${body.kind}`, note: body.note || null });
    const r = await reassessIncident(tx, id, `Community observation: ${label}`);
    await notifyRole(tx, 'coordinator', { type: 'community_observation', title: 'New community observation', body: `A community member ${label} for "${inc.title}".`, incidentId: id, dedupeKey: `obs:${ins.id}` });
    if (inc.reporterId) await notify(tx, { userId: inc.reporterId, type: 'community_observation', title: 'Someone responded to your report', body: `A community member ${label}.`, incidentId: id, dedupeKey: `obs:${ins.id}:r` });
    return { observationId: ins.id as string, distanceKm: distance, confidence: r?.assessment.confidence };
  });
  res.status(201).json(out);
}));

/* ---------------------------------------------------------------- evidence */
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': b => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP'
};
incidentsRouter.post('/incidents/:id/evidence', lim(10), express.raw({ type: Object.keys(MAGIC), limit: '1.5mb' }), h(async (req, res) => {
  const user = req.user!, id = idParam(req);
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
  const buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf) || !buf.length || !MAGIC[mime] || !MAGIC[mime](buf)) throw new HttpError(400, 'Send a JPEG, PNG or WebP image (max 1.5 MB) as the request body.');
  const out = await withTx(async tx => {
    const inc = (await query<any>(`SELECT id,status,reporter_id AS "reporterId" FROM incidents WHERE id=$1 FOR UPDATE`, [id], tx))[0];
    if (!inc) throw new HttpError(404, 'Incident not found.');
    if (['Resolved', 'Closed', 'Rejected'].includes(inc.status)) throw new HttpError(409, 'This incident is no longer open.');
    const count = (await query<any>(`SELECT COUNT(*)::int AS c FROM incident_evidence WHERE incident_id=$1`, [id], tx))[0].c as number;
    if (count >= 8) throw new HttpError(409, 'This incident already has the maximum number of photos.');
    const ev = (await query<any>(`INSERT INTO incident_evidence (incident_id,uploaded_by,mime,size_bytes,data) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [id, user.id, mime, buf.length, buf], tx))[0];
    await flagForReview(tx, id);
    await logVerification(tx, { incidentId: id, actorId: user.id, actorRole: user.role, event: 'evidence_added', note: 'A photo was attached.' });
    await reassessIncident(tx, id, 'Photo evidence attached');
    return { id: ev.id as string };
  });
  res.status(201).json(out);
}));

incidentsRouter.get('/evidence/:id', h(async (req, res) => {
  const user = req.user!;
  const row = (await query<any>(`SELECT e.mime,e.data,e.uploaded_by AS "uploadedBy",i.reporter_id AS "reporterId" FROM incident_evidence e JOIN incidents i ON i.id=e.incident_id WHERE e.id=$1`, [idParam(req)]))[0];
  if (!row) throw new HttpError(404, 'Photo not found.');
  if (user.role !== 'coordinator' && row.uploadedBy !== user.id && row.reporterId !== user.id) throw new HttpError(403, 'You do not have access to this photo.');
  res.set({ 'Content-Type': row.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600', 'Content-Disposition': 'inline' }).send(row.data);
}));

/* ---------------------------------------------------------------- coordinator review (human in the loop) */
const reviewSchema = z.object({
  decision: z.enum(['Verified', 'Rejected', 'Under review']),
  note: z.string().trim().max(1000).optional(),
  priorityOverride: z.enum(LEVELS as [Level, ...Level[]]).nullable().optional(),
  peopleAffected: z.number().int().min(0).max(100000).optional(),
  urgency: z.number().int().min(1).max(10).optional()
});
incidentsRouter.post('/incidents/:id/review', coordinatorOnly, h(async (req, res) => {
  const user = req.user!, id = idParam(req);
  const body = parse(reviewSchema, req.body);
  await withTx(async tx => {
    const cur = (await query<any>(`SELECT id,title,status,verification_status AS v,reporter_id AS "reporterId",incident_type AS type,lat,lon,location_label AS "locationLabel" FROM incidents WHERE id=$1 FOR UPDATE`, [id], tx))[0];
    if (!cur) throw new HttpError(404, 'Incident not found.');
    if (['Resolved', 'Closed'].includes(cur.status)) throw new HttpError(409, `This incident is ${cur.status.toLowerCase()}.`);
    if (body.decision === 'Rejected') {
      await releaseAllForIncident(tx, id, user, 'Report rejected by a coordinator');
    }
    const status = body.decision === 'Verified' ? (['Reported', 'Under review', 'Rejected'].includes(cur.status) ? 'Verified' : cur.status)
      : body.decision === 'Rejected' ? 'Rejected' : (['Reported', 'Rejected'].includes(cur.status) ? 'Under review' : cur.status);
    await query(`UPDATE incidents SET verification_status=$2,verified=$3,status=$4,review_status=$5,reviewed_by=$6,reviewed_at=NOW(),review_note=$7,updated_at=NOW() WHERE id=$1`,
      [id, body.decision, body.decision === 'Verified', status, body.decision === 'Under review' ? 'Needs review' : 'Reviewed', user.id, body.note ?? null], tx);
    if (body.priorityOverride !== undefined) await query(`UPDATE incidents SET priority_override=$2 WHERE id=$1`, [id, body.priorityOverride], tx);
    if (body.urgency !== undefined) await query(`UPDATE incidents SET urgency=$2 WHERE id=$1`, [id, body.urgency], tx);
    if (body.peopleAffected !== undefined) {
      await query(`UPDATE incidents SET people_affected=$2,people_verified=TRUE WHERE id=$1`, [id, body.peopleAffected], tx);
      await query(`DELETE FROM incident_needs WHERE incident_id=$1 AND source='ESTIMATE'`, [id], tx);       // refresh estimates, keep coordinator-set needs
      for (const n of defaultNeeds(cur.type, body.peopleAffected))
        await query(`INSERT INTO incident_needs (incident_id,resource_type,quantity_needed,source) VALUES ($1,$2,$3,'ESTIMATE') ON CONFLICT (incident_id,resource_type) DO NOTHING`, [id, n.resourceType, n.quantity], tx);
      await query(`DELETE FROM allocations WHERE incident_id=$1 AND status='Recommended'`, [id], tx);       // stale proposals
    }
    await logVerification(tx, { incidentId: id, actorId: user.id, actorRole: 'coordinator', event: 'coordinator_review', from: cur.v, to: body.decision, note: body.note ?? null });
    const r = await reassessIncident(tx, id, `Coordinator review: ${body.decision}`);

    if (cur.reporterId) {
      const t = body.decision === 'Verified' ? ['report_verified', 'Your report was verified'] : body.decision === 'Rejected' ? ['report_rejected', 'Your report was not accepted'] : ['report_reviewed', 'A coordinator is reviewing your report'];
      await notify(tx, { userId: cur.reporterId, type: t[0], title: t[1], incidentId: id, dedupeKey: `review:${id}:${body.decision}:${Date.now() / 60000 | 0}`,
        body: `${body.note ? `Coordinator note: ${body.note}. ` : ''}${body.decision === 'Verified' ? 'Resources may now be requested. Call 112 in immediate danger.' : body.decision === 'Rejected' ? 'If this was a mistake, submit a new report with more detail.' : 'You will be notified of the outcome.'}` });
    }
    const storedOverride = (await query<any>(`SELECT priority_override AS o FROM incidents WHERE id=$1`, [id], tx))[0]?.o as Level | null;
    const level = effectiveLevel(r!.assessment.level, storedOverride);
    if (body.decision === 'Verified' && (level === 'Critical' || level === 'High')) {
      const types = [...new Set(defaultNeeds(cur.type as IncidentType, body.peopleAffected ?? 1).map(n => n.resourceType))];
      const providers = await query<any>(`SELECT DISTINCT p.id FROM providers p JOIN resources r ON r.provider_id=p.id WHERE r.quantity_available>0 AND r.resource_type=ANY($1::text[]) AND ST_DWithin(p.geom, ST_SetSRID(ST_MakePoint($3,$2),4326)::geography, 25000)`, [types, cur.lat, cur.lon], tx);
      for (const p of providers) await notifyProvider(tx, p.id, { type: 'incident_matches_resource', title: 'Verified incident near you', incidentId: id, dedupeKey: `match:${id}:${p.id}`,
        body: `${cur.type} at ${cur.locationLabel}. A coordinator may send a request if your resources fit. This is awareness only, not a dispatch instruction.` });
    }
  });
  res.json({ incident: await fetchIncident(id, user) });
}));

incidentsRouter.post('/incidents/:id/reassess', coordinatorOnly, h(async (req, res) => {
  const id = idParam(req);
  const row = (await query<any>(`SELECT lat,lon FROM incidents WHERE id=$1`, [id]))[0];
  if (!row) throw new HttpError(404, 'Incident not found.');
  const weather = await getWeatherSummary(row.lat, row.lon);
  const result = await withTx(tx => reassessIncident(tx, id, 'Manual reassessment by coordinator', { weather }));
  res.json({ assessment: result?.assessment, incident: await fetchIncident(id, req.user!) });
}));

incidentsRouter.patch('/incidents/:id/status', coordinatorOnly, h(async (req, res) => {
  const user = req.user!, id = idParam(req);
  const { status, note } = parse(z.object({ status: z.enum(['Resolved', 'Closed']), note: z.string().trim().max(500).optional() }), req.body);
  await withTx(async tx => {
    const cur = (await query<any>(`SELECT title,status,reporter_id AS "reporterId" FROM incidents WHERE id=$1 FOR UPDATE`, [id], tx))[0];
    if (!cur) throw new HttpError(404, 'Incident not found.');
    if (['Resolved', 'Closed', 'Rejected'].includes(cur.status)) throw new HttpError(409, `This incident is already ${cur.status.toLowerCase()}.`);
    await releaseAllForIncident(tx, id, user, `Incident ${status.toLowerCase()}`);
    await query(`UPDATE incidents SET status=$2,updated_at=NOW() WHERE id=$1`, [id, status], tx);
    await logVerification(tx, { incidentId: id, actorId: user.id, actorRole: 'coordinator', event: 'status_changed', from: cur.status, to: status, note: note ?? null });
    if (cur.reporterId) await notify(tx, { userId: cur.reporterId, type: 'incident_closed', title: `Incident ${status.toLowerCase()}`, incidentId: id, body: `"${cur.title}" was marked ${status.toLowerCase()}.${note ? ` Note: ${note}` : ''}`, dedupeKey: `closed:${id}` });
  });
  res.json({ incident: await fetchIncident(id, user) });
}));

/* ---------------------------------------------------------------- needs, recommendations */
incidentsRouter.put('/incidents/:id/needs', coordinatorOnly, h(async (req, res) => {
  const id = idParam(req);
  const { needs } = parse(z.object({ needs: z.array(z.object({ resourceType: z.enum(RESOURCE_TYPES), quantity: z.number().int().min(1).max(100000) })).max(8) }), req.body);
  if (new Set(needs.map(n => n.resourceType)).size !== needs.length) throw new HttpError(400, 'Each resource type may appear only once.');
  await withTx(async tx => {
    const inc = (await query<any>(`SELECT status FROM incidents WHERE id=$1 FOR UPDATE`, [id], tx))[0];
    if (!inc) throw new HttpError(404, 'Incident not found.');
    await query(`DELETE FROM incident_needs WHERE incident_id=$1`, [id], tx);
    for (const n of needs) await query(`INSERT INTO incident_needs (incident_id,resource_type,quantity_needed,source) VALUES ($1,$2,$3,'COORDINATOR')`, [id, n.resourceType, n.quantity], tx);
    await query(`DELETE FROM allocations WHERE incident_id=$1 AND status='Recommended'`, [id], tx);   // proposals were based on the old needs
  });
  res.json({ plan: await getPlanView(db, id) });
}));

incidentsRouter.get('/incidents/:id/plan', coordinatorOnly, h(async (req, res) => { res.json({ plan: await getPlanView(db, idParam(req)) }); }));

incidentsRouter.post('/incidents/:id/recommend', coordinatorOnly, lim(20), h(async (req, res) => {
  const id = idParam(req);
  const plan = await generateRecommendations(id, req.user!);
  res.json({ plan: await getPlanView(db, id), warnings: plan.warnings,
    disclaimer: 'Recommendations are decision support only. Nothing is reserved or dispatched until a coordinator approves each line, and availability is re-checked at approval.' });
}));

export { ensureNeeds };
