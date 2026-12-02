import { pool, query, withTx, type Db } from './db.js';
import { assertProviderOwner, type AuthUser } from './auth.js';
import { HttpError } from './http.js';
import { getRoadRoutes } from './live.js';
import { buildPlan, estimateTravel, MAX_SEARCH_RADIUS_KM, type Candidate, type Plan, type Travel } from './matching.js';
import { notify, notifyProvider, notifyRole } from './notify.js';
import { defaultNeeds, haversineKm, type IncidentType, type Need, type ResourceType } from './scoring.js';

/** Statuses that currently hold reserved units. */
export const HOLDING = ['Approved', 'Assigned', 'Accepted', 'En route', 'Arrived'] as const;
/** Statuses that count towards covering an incident's need. */
export const COMMITTED = [...HOLDING, 'Completed'] as const;
const sqlList = (xs: readonly string[]) => xs.map(x => `'${x}'`).join(',');

export const ALLOCATION_COLS = `a.id,a.incident_id AS "incidentId",a.resource_id AS "resourceId",p.id AS "providerId",p.name AS "providerName",p.verified AS "providerVerified",
 r.resource_type AS "resourceType",a.quantity,a.status,a.score,a.rationale,a.reserved,a.approved_by AS "approvedBy",a.approved_at AS "approvedAt",
 a.accepted_at AS "acceptedAt",a.completed_at AS "completedAt",a.decline_reason AS "declineReason",a.created_at AS "createdAt",a.updated_at AS "updatedAt"`;
export const ALLOCATION_FROM = `FROM allocations a JOIN resources r ON r.id=a.resource_id JOIN providers p ON p.id=r.provider_id`;

/* ------------------------------------------------------------------ inventory primitives */
type Locked = { id: string; providerId: string; resourceType: string; total: number; available: number; reserved: number };
export async function lockResource(tx: Db, id: string): Promise<Locked> {
  const rows = await query<any>(`SELECT id,provider_id AS "providerId",resource_type AS "resourceType",quantity_total AS total,quantity_available AS available,quantity_reserved AS reserved FROM resources WHERE id=$1 FOR UPDATE`, [id], tx);
  if (!rows.length) throw new HttpError(404, 'Resource not found.');
  return rows[0];
}
const statusFor = (available: number, total: number) => available <= 0 ? 'Unavailable' : available < total ? 'Partially available' : 'Available';

/** Apply absolute inventory values to a row that this transaction has already locked, and write an audit event. */
export async function writeInventory(tx: Db, cur: Locked, next: { total: number; available: number; reserved: number }, actorId: string | null, reason: string, allocationId: string | null = null, confirmed = false) {
  if ([next.total, next.available, next.reserved].some(n => !Number.isInteger(n) || n < 0)) throw new HttpError(400, 'Quantities must be whole numbers of zero or more.');
  if (next.available + next.reserved > next.total) throw new HttpError(409, `Available (${next.available}) plus reserved (${next.reserved}) cannot exceed total (${next.total}).`);
  await query(`UPDATE resources SET quantity_total=$2,quantity_available=$3,quantity_reserved=$4,status=$5,updated_at=NOW(),last_verified_at=CASE WHEN $6 THEN NOW() ELSE last_verified_at END WHERE id=$1`,
    [cur.id, next.total, next.available, next.reserved, statusFor(next.available, next.total), confirmed], tx);
  await query(`INSERT INTO resource_events (resource_id,actor_id,allocation_id,reason,available_before,available_after,reserved_before,reserved_after,total_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [cur.id, actorId, allocationId, reason, cur.available, next.available, cur.reserved, next.reserved, next.total], tx);
  if (cur.available > 0 && next.available === 0) {
    await notifyRole(tx, 'coordinator', { type: 'availability_changed', title: 'Provider availability changed', body: `${cur.resourceType} is now fully committed or unavailable at one provider.`, dedupeKey: `avail0:${cur.id}:${Date.now() / 600000 | 0}` });
  } else if (cur.available === 0 && next.available > 0) {
    await notifyRole(tx, 'coordinator', { type: 'availability_changed', title: 'Provider availability changed', body: `${cur.resourceType} is available again (${next.available} unit(s)).`, dedupeKey: `availN:${cur.id}:${Date.now() / 600000 | 0}` });
  }
}

/* ------------------------------------------------------------------ planning */
export async function loadCandidates(db: Db): Promise<Candidate[]> {
  return query<Candidate>(
    `SELECT r.id AS "resourceId",r.provider_id AS "providerId",p.name AS "providerName",p.provider_type AS "providerType",p.verified AS "providerVerified",p.lat,p.lon,
            r.resource_type AS "resourceType",r.quantity_available AS "quantityAvailable",r.quantity_total AS "quantityTotal",r.quantity_reserved AS "quantityReserved",
            r.updated_at AS "inventoryUpdatedAt",r.last_verified_at AS "lastVerifiedAt",
            (SELECT COUNT(*)::int FROM allocations a WHERE a.provider_id=p.id AND a.status IN (${sqlList(HOLDING)})) AS "activeAllocations"
     FROM resources r JOIN providers p ON p.id=r.provider_id WHERE r.quantity_available>0`, [], db);
}

async function committedByType(db: Db, incidentId: string) {
  const rows = await query<any>(`SELECT r.resource_type AS "resourceType",SUM(a.quantity)::int AS qty FROM allocations a JOIN resources r ON r.id=a.resource_id WHERE a.incident_id=$1 AND a.status IN (${sqlList(COMMITTED)}) GROUP BY r.resource_type`, [incidentId], db);
  return Object.fromEntries(rows.map(r => [r.resourceType, r.qty])) as Partial<Record<ResourceType, number>>;
}

export async function ensureNeeds(db: Db, incident: { id: string; incidentType: IncidentType; peopleAffected: number }): Promise<Need[]> {
  let rows = await query<any>(`SELECT resource_type AS "resourceType",quantity_needed AS quantity FROM incident_needs WHERE incident_id=$1 ORDER BY resource_type`, [incident.id], db);
  if (!rows.length) {
    for (const n of defaultNeeds(incident.incidentType, incident.peopleAffected))
      await query(`INSERT INTO incident_needs (incident_id,resource_type,quantity_needed,source) VALUES ($1,$2,$3,'ESTIMATE') ON CONFLICT (incident_id,resource_type) DO NOTHING`, [incident.id, n.resourceType, n.quantity], db);
    rows = await query<any>(`SELECT resource_type AS "resourceType",quantity_needed AS quantity FROM incident_needs WHERE incident_id=$1 ORDER BY resource_type`, [incident.id], db);
  }
  return rows;
}

/** Compute and persist a ranked recommendation. Nothing is reserved or dispatched; a coordinator must approve each line. */
export async function generateRecommendations(incidentId: string, user: AuthUser): Promise<Plan> {
  const inc = (await query<any>(`SELECT id,title,incident_type AS "incidentType",people_affected AS "peopleAffected",lat,lon,status,verification_status AS "verificationStatus" FROM incidents WHERE id=$1`, [incidentId]))[0];
  if (!inc) throw new HttpError(404, 'Incident not found.');
  if (['Resolved', 'Closed', 'Rejected'].includes(inc.status)) throw new HttpError(409, `This incident is ${inc.status.toLowerCase()}; resources cannot be recommended.`);

  const db = pool as unknown as Db;
  const needs = await ensureNeeds(db, inc);
  const committed = await committedByType(db, incidentId);
  // A resource already holding units for this incident cannot be proposed again (one live line per incident+resource).
  const held = new Set((await query<any>(`SELECT resource_id FROM allocations WHERE incident_id=$1 AND status IN (${sqlList(HOLDING)})`, [incidentId], db)).map(r => r.resource_id as string));
  const candidates = (await loadCandidates(db)).filter(c => !held.has(c.resourceId));

  // Road routes (OSRM) for the closest relevant providers; everyone else uses the straight-line estimate.
  const types = new Set(needs.map(n => n.resourceType));
  const near = new Map<string, { id: string; lat: number; lon: number; d: number }>();
  for (const c of candidates) if (types.has(c.resourceType)) {
    const d = haversineKm(inc.lat, inc.lon, c.lat, c.lon);
    if (d <= MAX_SEARCH_RADIUS_KM) near.set(c.providerId, { id: c.providerId, lat: c.lat, lon: c.lon, d });
  }
  const closest = [...near.values()].sort((a, b) => a.d - b.d).slice(0, 12);
  const roads = await getRoadRoutes(closest, inc);
  const travelByProvider = new Map<string, Travel>();
  for (const p of near.values()) travelByProvider.set(p.id, roads.get(p.id) ?? estimateTravel(p.d));

  const plan = buildPlan({ incident: inc, needs, committed, candidates, travelByProvider });

  await withTx(async tx => {
    await query(`DELETE FROM allocations WHERE incident_id=$1 AND status='Recommended'`, [incidentId], tx);
    for (const a of plan.allocations) {
      await query(`INSERT INTO allocations (incident_id,resource_id,provider_id,quantity,score,rationale,status) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'Recommended')
                   ON CONFLICT DO NOTHING`, [incidentId, a.resourceId, a.providerId, a.quantity, a.score, JSON.stringify(a.rationale)], tx);
    }
    await query(`INSERT INTO agent_runs (incident_id,agent_name,input_summary,output_summary) VALUES ($1,'Resource Matching',$2::jsonb,$3::jsonb)`,
      [incidentId, JSON.stringify({ requestedBy: user.id, needs }), JSON.stringify({ requirements: plan.requirements, unmet: plan.unmet, allocations: plan.allocations.length })], tx);
    if (plan.unmet.length) {
      const sig = plan.unmet.map(u => `${u.resourceType}${u.quantity}`).join('|');
      await notifyRole(tx, 'coordinator', { type: 'resource_shortage', title: 'Resource shortage', incidentId,
        body: `Unmet needs for "${inc.title}": ${plan.unmet.map(u => `${u.quantity} × ${u.resourceType}`).join(', ')}.`, dedupeKey: `shortage:${incidentId}:${sig}` });
    }
  });
  return plan;
}

export async function getPlanView(db: Db, incidentId: string) {
  const inc = (await query<any>(`SELECT id,incident_type AS "incidentType",people_affected AS "peopleAffected",lat,lon FROM incidents WHERE id=$1`, [incidentId], db))[0];
  if (!inc) throw new HttpError(404, 'Incident not found.');
  const needs = await ensureNeeds(db, inc);
  const sources = await query<any>(`SELECT resource_type AS "resourceType",source FROM incident_needs WHERE incident_id=$1`, [incidentId], db);
  const committed = await committedByType(db, incidentId);
  const plannedRows = await query<any>(`SELECT r.resource_type AS "resourceType",SUM(a.quantity)::int AS qty FROM allocations a JOIN resources r ON r.id=a.resource_id WHERE a.incident_id=$1 AND a.status='Recommended' GROUP BY r.resource_type`, [incidentId], db);
  const planned = Object.fromEntries(plannedRows.map(r => [r.resourceType, r.qty])) as Record<string, number>;
  const candidates = (await loadCandidates(db)).filter(c => haversineKm(inc.lat, inc.lon, c.lat, c.lon) <= MAX_SEARCH_RADIUS_KM);
  const requirements = needs.map(n => {
    const c = Math.min(committed[n.resourceType] ?? 0, n.quantity), p = Math.min(planned[n.resourceType] ?? 0, n.quantity - c);
    const pool = candidates.filter(x => x.resourceType === n.resourceType);
    return { resourceType: n.resourceType, needed: n.quantity, committed: c, planned: p, unmet: Math.max(0, n.quantity - c - p),
      availableNearby: pool.reduce((s, x) => s + x.quantityAvailable, 0), candidates: pool.length, source: sources.find(s => s.resourceType === n.resourceType)?.source ?? 'ESTIMATE' };
  });
  const allocations = await query<any>(`SELECT ${ALLOCATION_COLS} ${ALLOCATION_FROM} WHERE a.incident_id=$1 ORDER BY a.created_at, r.resource_type`, [incidentId], db);
  return { requirements, unmet: requirements.filter(r => r.unmet > 0).map(r => ({ resourceType: r.resourceType, quantity: r.unmet })), allocations };
}

/* ------------------------------------------------------------------ incident status sync */
export async function syncIncidentStatus(tx: Db, incidentId: string) {
  const inc = (await query<any>(`SELECT status,verification_status AS v FROM incidents WHERE id=$1 FOR UPDATE`, [incidentId], tx))[0];
  if (!inc || !['Verified', 'Reported', 'Under review', 'Allocated', 'Responding'].includes(inc.status)) return;
  const rows = await query<any>(`SELECT status FROM allocations WHERE incident_id=$1`, [incidentId], tx);
  const has = (...s: string[]) => rows.some(r => s.includes(r.status));
  let next = inc.status;
  if (has('Accepted', 'En route', 'Arrived', 'Completed')) next = 'Responding';
  else if (has('Approved', 'Assigned')) next = 'Allocated';
  else if (['Allocated', 'Responding'].includes(inc.status)) next = inc.v === 'Verified' ? 'Verified' : 'Reported';
  if (next !== inc.status) await query(`UPDATE incidents SET status=$2,updated_at=NOW() WHERE id=$1`, [incidentId, next], tx);
}

/* ------------------------------------------------------------------ approval (reservation) */
export async function approveAllocation(allocationId: string, user: AuthUser) {
  return withTx(async tx => {
    const a = (await query<any>(
      `SELECT a.id,a.status,a.quantity,a.resource_id AS "resourceId",a.incident_id AS "incidentId",i.status AS "incidentStatus",i.title,i.location_label AS "locationLabel",i.reporter_id AS "reporterId",i.verification_status AS "verificationStatus"
       FROM allocations a JOIN incidents i ON i.id=a.incident_id WHERE a.id=$1 FOR UPDATE OF a`, [allocationId], tx))[0];
    if (!a) throw new HttpError(404, 'Recommendation not found.');
    if (a.status !== 'Recommended') throw new HttpError(409, `This allocation is already ${a.status}.`);
    if (['Resolved', 'Closed', 'Rejected'].includes(a.incidentStatus)) throw new HttpError(409, `The incident is ${a.incidentStatus.toLowerCase()}.`);

    const res = await lockResource(tx, a.resourceId);              // row lock: concurrent approvals queue here
    if (res.available < a.quantity) {
      throw new HttpError(409, `Only ${res.available} ${res.resourceType} unit(s) are available now (${a.quantity} requested). Another incident may have reserved them. Generate a new recommendation.`, { availableNow: res.available });
    }
    await writeInventory(tx, res, { total: res.total, available: res.available - a.quantity, reserved: res.reserved + a.quantity }, user.id, `Reserved ${a.quantity} for incident`, a.id);
    const updated = (await query<any>(
      `UPDATE allocations SET status='Approved',reserved=TRUE,provider_id=$2,approved_by=$3,approved_by_user=$4,approved_at=NOW(),updated_at=NOW() WHERE id=$1 RETURNING id`,
      [a.id, res.providerId, user.name, user.id], tx))[0];
    await syncIncidentStatus(tx, a.incidentId);

    await notifyProvider(tx, res.providerId, { type: 'new_resource_request', title: 'New resource request', incidentId: a.incidentId, allocationId: a.id, dedupeKey: `alloc:${a.id}:approved`,
      body: `${a.quantity} × ${res.resourceType} requested for "${a.title}" (${a.locationLabel}). Open Resource Requests to accept or decline.` });
    if (a.reporterId) await notify(tx, { userId: a.reporterId, type: 'request_status', title: 'Resources requested for your report', incidentId: a.incidentId, allocationId: a.id, dedupeKey: `alloc:${a.id}:approved:r`,
      body: `A coordinator approved a request for ${a.quantity} × ${res.resourceType}. The provider has been asked to accept it. This is not a guarantee of arrival; call 112 for immediate danger.` });
    return updated.id as string;
  });
}

/* ------------------------------------------------------------------ status transitions */
type Next = 'Accepted' | 'Rejected' | 'En route' | 'Arrived' | 'Completed' | 'Cancelled';
const PROVIDER_FLOW: Record<string, Next[]> = {
  Approved: ['Accepted', 'Rejected'], Assigned: ['Accepted', 'Rejected'],
  Accepted: ['En route', 'Cancelled'], 'En route': ['Arrived', 'Cancelled'], Arrived: ['Completed', 'Cancelled']
};

export async function transitionAllocation(allocationId: string, user: AuthUser, to: Next, reason?: string) {
  return withTx(async tx => {
    const a = (await query<any>(
      `SELECT a.id,a.status,a.quantity,a.reserved,a.resource_id AS "resourceId",a.incident_id AS "incidentId",r.provider_id AS "providerId",r.resource_type AS "resourceType",p.name AS "providerName",
              i.title,i.reporter_id AS "reporterId",a.rationale
       FROM allocations a JOIN resources r ON r.id=a.resource_id JOIN providers p ON p.id=r.provider_id JOIN incidents i ON i.id=a.incident_id
       WHERE a.id=$1 FOR UPDATE OF a`, [allocationId], tx))[0];
    if (!a) throw new HttpError(404, 'Allocation not found.');
    const isCoordinator = user.role === 'coordinator';
    if (!isCoordinator) assertProviderOwner(user, a.providerId);

    let allowed: Next[] = PROVIDER_FLOW[a.status] ?? [];
    if (isCoordinator) {
      allowed = [...allowed];
      if (a.status === 'Recommended') allowed = ['Rejected'];
      else if ((HOLDING as readonly string[]).includes(a.status) && !allowed.includes('Cancelled')) allowed.push('Cancelled');
    }
    if (!allowed.includes(to)) throw new HttpError(409, `An allocation that is "${a.status}" cannot be changed to "${to}".`);
    if ((to === 'Rejected' || to === 'Cancelled') && !isCoordinator && !(reason && reason.trim().length >= 3)) throw new HttpError(400, 'Please give a short reason.');

    const stamps = to === 'Accepted' ? ',accepted_at=NOW()' : to === 'Completed' ? ',completed_at=NOW()' : '';
    await query(`UPDATE allocations SET status=$2,decline_reason=COALESCE($3,decline_reason),updated_at=NOW()${stamps} WHERE id=$1`, [a.id, to, reason?.trim() || null], tx);

    if (a.reserved && ['Rejected', 'Cancelled', 'Completed'].includes(to)) await releaseReservation(tx, a, user.id, `Released (${to})`);
    await syncIncidentStatus(tx, a.incidentId);

    const label = `${a.quantity} × ${a.resourceType}`;
    const eta = a.rationale?.etaMinutes ? ` Estimated travel time about ${a.rationale.etaMinutes} min.` : '';
    if (a.reporterId && ['Accepted', 'En route', 'Arrived', 'Completed', 'Cancelled'].includes(to)) {
      const msg: Record<string, string> = {
        Accepted: `${a.providerName} accepted the request for ${label}.${eta}`, 'En route': `${a.providerName} marked ${label} as en route.`,
        Arrived: `${a.providerName} marked ${label} as arrived at the location.`, Completed: `${a.providerName} marked the response as completed.`, Cancelled: `The request for ${label} was cancelled. A coordinator may arrange other resources.`
      };
      await notify(tx, { userId: a.reporterId, type: 'request_status', title: `Resource request ${to.toLowerCase()}`, body: msg[to], incidentId: a.incidentId, allocationId: a.id, dedupeKey: `alloc:${a.id}:${to}:r` });
    }
    if (isCoordinator && (to === 'Cancelled' || to === 'Rejected') && a.status !== 'Recommended') {
      await notifyProvider(tx, a.providerId, { type: 'request_cancelled', title: 'Resource request cancelled', body: `The request for ${label} (${a.title}) was cancelled by a coordinator.`, incidentId: a.incidentId, allocationId: a.id, dedupeKey: `alloc:${a.id}:cancelled` });
    }
    if (!isCoordinator) {
      const title = to === 'Rejected' ? 'Provider declined a request' : to === 'Cancelled' ? 'Provider cancelled a request' : `Provider update: ${to}`;
      await notifyRole(tx, 'coordinator', { type: to === 'Rejected' || to === 'Cancelled' ? 'allocation_declined' : 'allocation_progress', title, incidentId: a.incidentId, allocationId: a.id,
        body: `${a.providerName}: ${label} for "${a.title}" is now ${to}.${reason ? ` Reason: ${reason}` : ''}`, dedupeKey: `alloc:${a.id}:${to}:c` });
    }
    return { id: a.id as string, status: to };
  });
}

async function releaseReservation(tx: Db, a: { id: string; resourceId: string; quantity: number }, actorId: string, reason: string) {
  const res = await lockResource(tx, a.resourceId);
  const moved = Math.min(a.quantity, res.reserved);
  await writeInventory(tx, res, { total: res.total, available: res.available + moved, reserved: res.reserved - moved }, actorId, reason, a.id);
  await query(`UPDATE allocations SET reserved=FALSE WHERE id=$1`, [a.id], tx);
}

/** Cancel every unfinished allocation of an incident (used when it is resolved/closed/rejected) and free the stock. */
export async function releaseAllForIncident(tx: Db, incidentId: string, user: AuthUser, reason: string) {
  const rows = await query<any>(
    `SELECT a.id,a.status,a.quantity,a.reserved,a.resource_id AS "resourceId",r.provider_id AS "providerId",r.resource_type AS "resourceType",i.title
     FROM allocations a JOIN resources r ON r.id=a.resource_id JOIN incidents i ON i.id=a.incident_id
     WHERE a.incident_id=$1 AND a.status IN ('Recommended',${sqlList(HOLDING)}) FOR UPDATE OF a`, [incidentId], tx);
  for (const a of rows) {
    if (a.status === 'Recommended') { await query(`DELETE FROM allocations WHERE id=$1`, [a.id], tx); continue; }
    await query(`UPDATE allocations SET status='Cancelled',decline_reason=$2,updated_at=NOW() WHERE id=$1`, [a.id, reason], tx);
    if (a.reserved) await releaseReservation(tx, a, user.id, `Released (${reason})`);
    await notifyProvider(tx, a.providerId, { type: 'request_cancelled', title: 'Resource request cancelled', body: `The request for ${a.quantity} × ${a.resourceType} (${a.title}) was cancelled: ${reason}.`, incidentId, allocationId: a.id, dedupeKey: `alloc:${a.id}:cancelled` });
  }
}
