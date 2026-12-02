import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { NextFunction, Request, Response } from 'express';
import { query } from './db.js';
import { HttpError } from './http.js';

export type Role = 'public' | 'provider' | 'coordinator';
export type AuthUser = {
  id: string; name: string; email: string; role: Role;
  providerId: string | null; accountStatus: string; tokenVersion: number;
};
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { user?: AuthUser } }
}

/* ---------------- secrets ---------------- */
let cachedSecret: string | null = null;
export function jwtSecret(): string {
  if (cachedSecret) return cachedSecret;
  const fromEnv = process.env.JWT_SECRET;
  if (fromEnv && fromEnv.length >= 32) return (cachedSecret = fromEnv);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set to a random string of at least 32 characters in production.');
  }
  console.warn('[auth] JWT_SECRET missing or shorter than 32 chars. Using a temporary random secret: everyone is signed out whenever the API restarts.');
  return (cachedSecret = crypto.randomBytes(48).toString('hex'));
}
export function resetSecretCacheForTests() { cachedSecret = null; }

/* ---------------- JWT (HS256, no external dependency) ---------------- */
const b64u = (v: Buffer | string) => Buffer.from(v).toString('base64url');
export type TokenClaims = { sub: string; role: Role; tv: number; iat: number; exp: number };

export function signToken(claims: { sub: string; role: Role; tv: number }, ttlSeconds = 8 * 3600, secret = jwtSecret(), nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64u(JSON.stringify({ ...claims, iat, exp: iat + ttlSeconds }));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyToken(token: string, secret = jwtSecret(), nowMs = Date.now()): TokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  try {
    const head = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    if (head.alg !== 'HS256' || head.typ !== 'JWT') return null; // blocks alg:none and algorithm-confusion
    const expected = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenClaims;
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= nowMs) return null;
    if (typeof claims.sub !== 'string' || !['public', 'provider', 'coordinator'].includes(claims.role)) return null;
    return claims;
  } catch {
    return null;
  }
}

/* ---------------- passwords ---------------- */
const BCRYPT_COST = Number(process.env.BCRYPT_COST || 12);
export const hashPassword = (plain: string) => bcrypt.hash(plain, BCRYPT_COST);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);
// Used so that unknown e-mail addresses take as long to reject as wrong passwords.
export const DUMMY_HASH = bcrypt.hashSync('resqgrid-timing-equaliser', 4);

export function safeEqual(a: string, b: string): boolean {
  const ab = crypto.createHash('sha256').update(a).digest();
  const bb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ab, bb);
}

/* ---------------- middleware ---------------- */
export async function loadUser(id: string): Promise<AuthUser | null> {
  const rows = await query<any>(
    `SELECT id,name,email,role,provider_id AS "providerId",account_status AS "accountStatus",token_version AS "tokenVersion" FROM users WHERE id=$1`, [id]);
  return rows[0] || null;
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw new HttpError(401, 'Sign in required.');
    const claims = verifyToken(match[1]);
    if (!claims) throw new HttpError(401, 'Your session has expired. Please sign in again.');
    const user = await loadUser(claims.sub);
    if (!user || user.tokenVersion !== claims.tv) throw new HttpError(401, 'Your session is no longer valid. Please sign in again.');
    if (user.accountStatus !== 'active') throw new HttpError(403, 'This account is not active.');
    req.user = user;
    next();
  } catch (e) { next(e); }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, 'Sign in required.'));
    if (!roles.includes(req.user.role)) return next(new HttpError(403, 'Your role is not allowed to perform this action.'));
    next();
  };
}

/** Provider ownership: the signed-in provider user must own `providerId`. Coordinators pass. */
export function assertProviderOwner(user: AuthUser, providerId: string | null | undefined) {
  if (user.role === 'coordinator') return;
  if (user.role !== 'provider' || !user.providerId || user.providerId !== providerId) {
    throw new HttpError(403, 'You can only manage resources that belong to your own provider account.');
  }
}

export const publicUser = (u: AuthUser) => ({ id: u.id, name: u.name, email: u.email, role: u.role, providerId: u.providerId });
