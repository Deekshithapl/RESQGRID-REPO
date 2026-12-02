import { Router } from 'express';
import { z } from 'zod';
import { assertProviderOwner, requireRole } from '../auth.js';
import { pool, query, withTx, type Db } from '../db.js';
import { HttpError, h, idParam, parse } from '../http.js';
import { lockResource, writeInventory } from '../allocationsCore.js';
import { notifyProvider, notifyRole } from '../notify.js';
import { RESOURCE_TYPES } from '../scoring.js';

export const providersRouter = Router();
const db = pool as unknown as Db;
const PROVIDER_TYPES = ['Hospital', 'Shelter', 'NGO', 'Rescue team', 'Food and water', 'Ambulance', 'Other'] as const;

const RESOURCES_JSON = `COALESCE(json_agg(json_build_object('id',r.id,'resourceType',r.resource_type,'quantityTotal',r.quantity_total,'quantityAvailable',r.quantity_available,
  'quantityReserved',r.quantity_reserved,'status',r.status,'lastVerifiedAt',r.last_verified_at,'updatedAt',r.updated_at) ORDER BY r.resource_type) FILTER (WHERE r.id IS NOT NULL),'[]')`;

/** Directory visible to everyone. Contact details are coordinator-only. */
providersRouter.get('/providers', h(async (req, res) => {
  const coord = req.user!.role === 'coordinator';
  const rows = await query<any>(
    `SELECT p.id,p.name,p.provider_type AS "providerType",p.lat,p.lon,p.verified,p.source_mode AS "sourceMode",p.updated_at AS "updatedAt",p.verified_at AS "verifiedAt"
            ${coord ? ',p.contact_name AS "contactName",p.contact_phone AS "contactPhone"' : ''},${RESOURCES_JSON} AS resources
     FROM providers p LEFT JOIN resources r ON r.provider_id=p.id GROUP BY p.id ORDER BY p.verified DESC, p.name`);
  res.json({ items: rows, lastUpdated: new Date().toISOString() });
}));

providersRouter.patch('/providers/:id/verify', requireRole('coordinator'), h(async (req, res) => {
  const { verified, note } = parse(z.object({ verified: z.boolean(), note: z.string().trim().max(300).optional() }), req.body);
  const id = idParam(req);
  const rows = await query<any>(`UPDATE providers SET verified=$2,verified_by=$3,verified_at=CASE WHEN $2 THEN NOW() ELSE NULL END,updated_at=NOW() WHERE id=$1 RETURNING id,name,verified`, [id, verified, req.user!.id]);
  if (!rows.length) throw new HttpError(404, 'Provider not found.');
  await notifyProvider(db, id, { type: 'provider_verification', title: verified ? 'Your provider listing was verified' : 'Your provider verification was removed',
    body: `${verified ? 'Coordinators can now prioritise your resources.' : 'Please update your details and inventory.'}${note ? ` Note: ${note}` : ''}`, dedupeKey: `pv:${id}:${verified}:${Date.now() / 60000 | 0}` });
  res.json({ provider: rows[0] });
}));

/* ---------------------------------------------------------------- the signed-in provider's own account */
const provider = requireRole('provider');
function myProviderId(req: any): string {
  if (!req.user.providerId) throw new HttpError(403, 'This account is not linked to a provider profile.');
  return req.user.providerId;
}

providersRouter.get('/provider/me', provider, h(async (req, res) => {
  const pid = myProviderId(req);
  const prof = (await query<any>(
    `SELECT p.id,p.name,p.provider_type AS "providerType",p.contact_name AS "contactName",p.contact_phone AS "contactPhone",p.lat,p.lon,p.verified,p.verified_at AS "verifiedAt",${RESOURCES_JSON} AS resources
     FROM providers p LEFT JOIN resources r ON r.provider_id=p.id WHERE p.id=$1 GROUP BY p.id`, [pid]))[0];
  const stats = (await query<any>(
    `SELECT COUNT(*) FILTER (WHERE a.status IN ('Approved','Assigned'))::int AS pending,
            COUNT(*) FILTER (WHERE a.status IN ('Accepted','En route','Arrived'))::int AS active,
            COUNT(*) FILTER (WHERE a.status='Completed')::int AS completed
     FROM allocations a JOIN resources r ON r.id=a.resource_id WHERE r.provider_id=$1`, [pid]))[0];
  const events = await query<any>(
    `SELECT e.id,r.resource_type AS "resourceType",e.reason,e.available_before AS "availableBefore",e.available_after AS "availableAfter",e.reserved_before AS "reservedBefore",e.reserved_after AS "reservedAfter",e.created_at AS "createdAt"
     FROM resource_events e JOIN resources r ON r.id=e.resource_id WHERE r.provider_id=$1 ORDER BY e.created_at DESC LIMIT 25`, [pid]);
  res.json({ provider: prof, stats, events });
}));

providersRouter.put('/provider/me', provider, h(async (req, res) => {
  const pid = myProviderId(req);
  const b = parse(z.object({
    name: z.string().trim().min(2).max(160), providerType: z.enum(PROVIDER_TYPES),
    contactName: z.string().trim().max(120).optional().default(''), contactPhone: z.string().trim().max(40).optional().default(''),
    lat: z.number().min(6).max(37), lon: z.number().min(68).max(98)
  }), req.body);
  const cur = (await query<any>(`SELECT name,provider_type AS t,lat,lon,verified FROM providers WHERE id=$1`, [pid]))[0];
  const identityChanged = cur.name !== b.name || cur.t !== b.providerType || Math.abs(cur.lat - b.lat) > 1e-6 || Math.abs(cur.lon - b.lon) > 1e-6;
  await withTx(async tx => {
    await query(`UPDATE providers SET name=$2,provider_type=$3,contact_name=$4,contact_phone=$5,lat=$6,lon=$7,verified=CASE WHEN $8 THEN FALSE ELSE verified END,updated_at=NOW() WHERE id=$1`,
      [pid, b.name, b.providerType, b.contactName || null, b.contactPhone || null, b.lat, b.lon, identityChanged], tx);
    if (identityChanged && cur.verified) await notifyRole(tx, 'coordinator', { type: 'provider_registered', title: 'Provider details changed: re-verify', body: `${b.name} changed its name, type or location and needs verification again.`, dedupeKey: `pchg:${pid}:${Date.now() / 60000 | 0}` });
  });
  res.json({ ok: true, reverificationRequired: identityChanged && cur.verified });
}));

const stockSchema = z.object({ quantityTotal: z.number().int().min(0).max(100000), quantityAvailable: z.number().int().min(0).max(100000) });

/** Add a resource type or overwrite its totals. `available` means units free to assign now; reserved units are tracked separately. */
providersRouter.post('/provider/resources', provider, h(async (req, res) => {
  const pid = myProviderId(req);
  const b = parse(stockSchema.extend({ resourceType: z.enum(RESOURCE_TYPES) }), req.body);
  const id = await withTx(async tx => {
    const existing = (await query<any>(`SELECT id FROM resources WHERE provider_id=$1 AND resource_type=$2 FOR UPDATE`, [pid, b.resourceType], tx))[0];
    if (existing) {
      const cur = await lockResource(tx, existing.id);
      await writeInventory(tx, cur, { total: b.quantityTotal, available: b.quantityAvailable, reserved: cur.reserved }, req.user!.id, 'Provider inventory update', null, true);
      return existing.id as string;
    }
    if (b.quantityAvailable > b.quantityTotal) throw new HttpError(409, 'Available quantity cannot exceed total quantity.');
    const ins = (await query<any>(`INSERT INTO resources (provider_id,resource_type,quantity_total,quantity_available,status,last_verified_at) VALUES ($1,$2,$3,$4,$5,NOW()) RETURNING id`,
      [pid, b.resourceType, b.quantityTotal, b.quantityAvailable, b.quantityAvailable === 0 ? 'Unavailable' : b.quantityAvailable < b.quantityTotal ? 'Partially available' : 'Available'], tx))[0];
    await query(`INSERT INTO resource_events (resource_id,actor_id,reason,available_before,available_after,reserved_before,reserved_after,total_after) VALUES ($1,$2,'Resource added',0,$3,0,0,$4)`, [ins.id, req.user!.id, b.quantityAvailable, b.quantityTotal], tx);
    return ins.id as string;
  });
  res.status(201).json({ id });
}));

providersRouter.put('/provider/resources/:resourceId', provider, h(async (req, res) => {
  const b = parse(stockSchema, req.body);
  const id = idParam(req, 'resourceId');
  await withTx(async tx => {
    const cur = await lockResource(tx, id);
    assertProviderOwner(req.user!, cur.providerId);                       // ownership verification
    await writeInventory(tx, cur, { total: b.quantityTotal, available: b.quantityAvailable, reserved: cur.reserved }, req.user!.id, 'Provider inventory update', null, true);
  });
  res.json({ ok: true });
}));

/** "Availability confirmation": the provider re-confirms current numbers without changing them. */
providersRouter.post('/provider/resources/:resourceId/confirm', provider, h(async (req, res) => {
  const id = idParam(req, 'resourceId');
  await withTx(async tx => {
    const cur = await lockResource(tx, id);
    assertProviderOwner(req.user!, cur.providerId);
    await writeInventory(tx, cur, { total: cur.total, available: cur.available, reserved: cur.reserved }, req.user!.id, 'Availability confirmed by provider', null, true);
  });
  res.json({ ok: true, confirmedAt: new Date().toISOString() });
}));
