import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { pool, query, type Db } from '../db.js';
import { h, parse } from '../http.js';
import { notifyProvider, notifyRole } from '../notify.js';

export const notificationsRouter = Router();
const db = pool as unknown as Db;

notificationsRouter.get('/notifications', h(async (req, res) => {
  const user = req.user!;
  // "Inventory update required": nudge providers whose stock figures are older than 24 h (once per day).
  if (user.role === 'provider' && user.providerId) {
    const stale = (await query<any>(`SELECT COUNT(*)::int AS c FROM resources WHERE provider_id=$1 AND GREATEST(updated_at,COALESCE(last_verified_at,updated_at)) < NOW() - INTERVAL '24 hours'`, [user.providerId]))[0].c as number;
    if (stale > 0) await notifyProvider(db, user.providerId, { type: 'inventory_update_required', title: 'Inventory update required', body: `${stale} resource line(s) have not been updated or confirmed in over 24 hours. Responders rely on current numbers.`, dedupeKey: `stale:${user.providerId}:${new Date().toISOString().slice(0, 10)}` });
  }
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
  const items = await query<any>(`SELECT id,type,title,body,incident_id AS "incidentId",allocation_id AS "allocationId",read_at AS "readAt",created_at AS "createdAt" FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2`, [user.id, limit]);
  const unread = (await query<any>(`SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1 AND read_at IS NULL`, [user.id]))[0].c as number;
  res.json({ items, unread });
}));

notificationsRouter.post('/notifications/read', h(async (req, res) => {
  const b = parse(z.object({ ids: z.array(z.string().uuid()).max(200).optional(), all: z.boolean().optional() }), req.body);
  if (b.all) await query(`UPDATE notifications SET read_at=NOW() WHERE user_id=$1 AND read_at IS NULL`, [req.user!.id]);
  else if (b.ids?.length) await query(`UPDATE notifications SET read_at=NOW() WHERE user_id=$1 AND id=ANY($2::uuid[]) AND read_at IS NULL`, [req.user!.id, b.ids]);
  res.json({ ok: true });
}));

/* ---------------------------------------------------------------- safety announcements (area broadcasts) */
notificationsRouter.get('/announcements', h(async (_req, res) => {
  const items = await query<any>(`SELECT a.id,a.title,a.body,a.area_label AS "areaLabel",a.lat,a.lon,a.radius_km::float8 AS "radiusKm",a.created_at AS "createdAt",a.expires_at AS "expiresAt"
    FROM announcements a WHERE a.expires_at IS NULL OR a.expires_at > NOW() ORDER BY a.created_at DESC LIMIT 50`);
  res.json({ items });
}));

notificationsRouter.post('/announcements', requireRole('coordinator'), h(async (req, res) => {
  const b = parse(z.object({
    title: z.string().trim().min(3).max(140), body: z.string().trim().min(3).max(1500), areaLabel: z.string().trim().max(160).optional().default(''),
    lat: z.number().min(6).max(37).optional(), lon: z.number().min(68).max(98).optional(), radiusKm: z.number().min(0.1).max(500).optional(),
    expiresInHours: z.number().min(1).max(24 * 14).optional()
  }), req.body);
  const row = (await query<any>(
    `INSERT INTO announcements (title,body,area_label,lat,lon,radius_km,created_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $8::float8 IS NULL THEN NULL ELSE NOW() + ($8::float8 * INTERVAL '1 hour') END) RETURNING id`,
    [b.title, b.body, b.areaLabel, b.lat ?? null, b.lon ?? null, b.radiusKm ?? null, req.user!.id, b.expiresInHours ?? null]))[0];
  await notifyRole(db, 'all', { type: 'announcement', title: `Safety announcement: ${b.title}`, body: `${b.areaLabel ? `${b.areaLabel}. ` : ''}${b.body}`, dedupeKey: `ann:${row.id}` });
  res.status(201).json({ id: row.id });
}));
