import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { DUMMY_HASH, authenticate, hashPassword, publicUser, safeEqual, signToken, verifyPassword } from '../auth.js';
import { query, withTx } from '../db.js';
import { HttpError, h, parse } from '../http.js';
import { notifyRole } from '../notify.js';
import { RESOURCE_TYPES } from '../scoring.js';

export const authRouter = Router();

const limiter = rateLimit({ windowMs: 15 * 60_000, limit: Number(process.env.AUTH_RATE_LIMIT || 20), standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many attempts. Please wait a few minutes and try again.' } });
const PROVIDER_TYPES = ['Hospital', 'Shelter', 'NGO', 'Rescue team', 'Food and water', 'Ambulance', 'Other'] as const;

const password = z.string().min(8, 'Password must be at least 8 characters.').max(128)
  .refine(p => /[A-Za-z]/.test(p) && /\d/.test(p), 'Password must contain at least one letter and one number.');
const registerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email().max(200),
  password,
  role: z.enum(['public', 'provider', 'coordinator']),
  inviteCode: z.string().max(200).optional(),
  provider: z.object({
    name: z.string().trim().min(2).max(160),
    providerType: z.enum(PROVIDER_TYPES),
    lat: z.number().min(6).max(37), lon: z.number().min(68).max(98),
    contactName: z.string().trim().max(120).optional(),
    contactPhone: z.string().trim().max(40).optional(),
    resources: z.array(z.object({
      resourceType: z.enum(RESOURCE_TYPES),
      quantityTotal: z.number().int().min(0).max(100000),
      quantityAvailable: z.number().int().min(0).max(100000)
    }).refine(r => r.quantityAvailable <= r.quantityTotal, 'Available quantity cannot exceed total quantity.')).max(10).optional().default([])
  }).optional()
});

authRouter.post('/register', limiter, h(async (req, res) => {
  const body = parse(registerSchema, req.body);
  if (body.role === 'coordinator') {
    const expected = process.env.COORDINATOR_INVITE_CODE;
    if (!expected) throw new HttpError(403, 'Coordinator self-registration is disabled. Ask an administrator for an invite code or account.');
    if (!body.inviteCode || !safeEqual(body.inviteCode, expected)) throw new HttpError(403, 'Invalid coordinator invite code.');
  }
  if (body.role === 'provider' && !body.provider) throw new HttpError(400, 'Provider details are required for a provider account.');

  const passwordHash = await hashPassword(body.password);
  const user = await withTx(async tx => {
    let providerId: string | null = null;
    if (body.role === 'provider' && body.provider) {
      const p = body.provider;
      providerId = (await query<any>(
        `INSERT INTO providers (name,provider_type,contact_name,contact_phone,lat,lon,verified,source_mode) VALUES ($1,$2,$3,$4,$5,$6,FALSE,'PROVIDER_REPORTED') RETURNING id`,
        [p.name, p.providerType, p.contactName || null, p.contactPhone || null, p.lat, p.lon], tx))[0].id;
      const byType = new Map(p.resources.map(r => [r.resourceType, r]));      // one inventory row per resource type
      for (const r of byType.values()) {
        await query(`INSERT INTO resources (provider_id,resource_type,quantity_total,quantity_available,status,last_verified_at)
                     VALUES ($1,$2,$3,$4,$5,NOW())`,
          [providerId, r.resourceType, r.quantityTotal, r.quantityAvailable, r.quantityAvailable === 0 ? 'Unavailable' : r.quantityAvailable < r.quantityTotal ? 'Partially available' : 'Available'], tx);
      }
    }
    const rows = await query<any>(
      `INSERT INTO users (name,email,password_hash,role,account_status,provider_id) VALUES ($1,$2,$3,$4,'active',$5)
       RETURNING id,name,email,role,provider_id AS "providerId",account_status AS "accountStatus",token_version AS "tokenVersion"`,
      [body.name, body.email, passwordHash, body.role, providerId], tx).catch((e: any) => {
        if (e?.code === '23505') throw new HttpError(409, 'An account with this e-mail address already exists.');
        throw e;
      });
    if (providerId) await notifyRole(tx, 'coordinator', { type: 'provider_registered', title: 'New provider awaiting verification', body: `${body.provider!.name} (${body.provider!.providerType}) registered. Verify the listing before relying on its inventory.`, dedupeKey: `provider:${providerId}` });
    return rows[0];
  });
  const token = signToken({ sub: user.id, role: user.role, tv: user.tokenVersion });
  res.status(201).json({ token, user: publicUser(user) });
}));

authRouter.post('/login', limiter, h(async (req, res) => {
  const { email, password: pw } = parse(z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(128) }), req.body);
  const rows = await query<any>(`SELECT id,name,email,role,password_hash,provider_id AS "providerId",account_status AS "accountStatus",token_version AS "tokenVersion" FROM users WHERE email=$1`, [email]);
  const row = rows[0];
  const ok = await verifyPassword(pw, row?.password_hash || DUMMY_HASH);   // same cost whether or not the account exists
  if (!row || !ok) throw new HttpError(401, 'Incorrect e-mail or password.');
  if (row.accountStatus !== 'active') throw new HttpError(403, 'This account is not active. Contact an administrator.');
  await query(`UPDATE users SET last_login_at=NOW() WHERE id=$1`, [row.id]);
  res.json({ token: signToken({ sub: row.id, role: row.role, tv: row.tokenVersion }), user: publicUser(row) });
}));

authRouter.get('/me', authenticate, h(async (req, res) => { res.json({ user: publicUser(req.user!) }); }));

authRouter.post('/logout-all', authenticate, h(async (req, res) => {
  await query(`UPDATE users SET token_version=token_version+1, updated_at=NOW() WHERE id=$1`, [req.user!.id]);
  res.json({ ok: true });
}));

authRouter.post('/change-password', authenticate, limiter, h(async (req, res) => {
  const { currentPassword, newPassword } = parse(z.object({ currentPassword: z.string().min(1).max(128), newPassword: password }), req.body);
  const rows = await query<any>(`SELECT password_hash FROM users WHERE id=$1`, [req.user!.id]);
  if (!(await verifyPassword(currentPassword, rows[0].password_hash))) throw new HttpError(401, 'Current password is incorrect.');
  const updated = await query<any>(`UPDATE users SET password_hash=$2, token_version=token_version+1, updated_at=NOW() WHERE id=$1 RETURNING token_version AS "tokenVersion"`, [req.user!.id, await hashPassword(newPassword)]);
  res.json({ token: signToken({ sub: req.user!.id, role: req.user!.role, tv: updated[0].tokenVersion }) });
}));
