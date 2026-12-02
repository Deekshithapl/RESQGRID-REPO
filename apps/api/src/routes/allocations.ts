import { Router } from 'express';
import { z } from 'zod';
import { ALLOCATION_COLS, ALLOCATION_FROM, approveAllocation, transitionAllocation } from '../allocationsCore.js';
import { requireRole } from '../auth.js';
import { query } from '../db.js';
import { HttpError, h, idParam, parse } from '../http.js';

export const allocationsRouter = Router();

/** Coordinators see every allocation; providers only the ones on their own resources. */
allocationsRouter.get('/allocations', requireRole('coordinator', 'provider'), h(async (req, res) => {
  const user = req.user!;
  if (user.role === 'provider' && !user.providerId) throw new HttpError(403, 'This provider account is not linked to a provider profile.');
  const params: any[] = [];
  let where = `a.status <> 'Recommended'`;
  if (user.role === 'provider') { params.push(user.providerId); where += ` AND p.id=$${params.length}`; }
  if (user.role === 'coordinator' && req.query.status) { params.push(String(req.query.status)); where = `a.status=$${params.length}`; }
  const rows = await query<any>(
    `SELECT ${ALLOCATION_COLS},i.title AS "incidentTitle",i.incident_type AS "incidentType",i.location_label AS "locationLabel",i.lat AS "incidentLat",i.lon AS "incidentLon",
            i.urgency,i.people_affected AS "peopleAffected",i.verification_status AS "verificationStatus",COALESCE(i.priority_override,i.priority_level) AS "priorityLevel"
     ${ALLOCATION_FROM} JOIN incidents i ON i.id=a.incident_id WHERE ${where} ORDER BY a.updated_at DESC LIMIT 300`, params);
  res.json({ items: rows });
}));

allocationsRouter.post('/allocations/:id/approve', requireRole('coordinator'), h(async (req, res) => {
  const id = await approveAllocation(idParam(req), req.user!);
  const rows = await query<any>(`SELECT ${ALLOCATION_COLS} ${ALLOCATION_FROM} WHERE a.id=$1`, [id]);
  res.json({ allocation: rows[0], dispatchMode: 'HUMAN_APPROVED_REQUEST', message: 'Approved. The units are reserved and the provider has been notified. RESQGRID does not dispatch real emergency services.' });
}));

const statusSchema = z.object({ status: z.enum(['Accepted', 'Rejected', 'En route', 'Arrived', 'Completed', 'Cancelled']), reason: z.string().trim().max(500).optional() });
allocationsRouter.post('/allocations/:id/status', requireRole('coordinator', 'provider'), h(async (req, res) => {
  const body = parse(statusSchema, req.body);
  const out = await transitionAllocation(idParam(req), req.user!, body.status, body.reason);
  const rows = await query<any>(`SELECT ${ALLOCATION_COLS} ${ALLOCATION_FROM} WHERE a.id=$1`, [out.id]);
  res.json({ allocation: rows[0] });
}));
