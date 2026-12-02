import { query, type Db } from './db.js';

export type NotifyInput = { userId: string; type: string; title: string; body?: string; incidentId?: string | null; allocationId?: string | null; dedupeKey?: string | null };

export async function notify(db: Db, n: NotifyInput) {
  await query(
    `INSERT INTO notifications (user_id,type,title,body,incident_id,allocation_id,dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [n.userId, n.type, n.title.slice(0, 200), (n.body || '').slice(0, 1000), n.incidentId ?? null, n.allocationId ?? null, n.dedupeKey ?? null], db);
}

export async function notifyRole(db: Db, role: 'coordinator' | 'public' | 'provider' | 'all', n: Omit<NotifyInput, 'userId'>) {
  await query(
    `INSERT INTO notifications (user_id,type,title,body,incident_id,allocation_id,dedupe_key)
     SELECT id,$2,$3,$4,$5,$6,$7 FROM users WHERE account_status='active' AND ($1='all' OR role=$1)
     ON CONFLICT DO NOTHING`,
    [role, n.type, n.title.slice(0, 200), (n.body || '').slice(0, 1000), n.incidentId ?? null, n.allocationId ?? null, n.dedupeKey ?? null], db);
}

/** Notify the user account(s) that own a provider profile. */
export async function notifyProvider(db: Db, providerId: string | null, n: Omit<NotifyInput, 'userId'>) {
  if (!providerId) return;
  await query(
    `INSERT INTO notifications (user_id,type,title,body,incident_id,allocation_id,dedupe_key)
     SELECT id,$2,$3,$4,$5,$6,$7 FROM users WHERE provider_id=$1 AND account_status='active'
     ON CONFLICT DO NOTHING`,
    [providerId, n.type, n.title.slice(0, 200), (n.body || '').slice(0, 1000), n.incidentId ?? null, n.allocationId ?? null, n.dedupeKey ?? null], db);
}
