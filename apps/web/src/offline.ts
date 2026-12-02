import { ApiError, NetworkError, api } from './api';
import type { ReportPayload } from './types';

/**
 * Offline-first reporting. A report that cannot be sent is kept in a local outbox with a client-generated
 * reference. The server treats (user, clientRef) as an idempotency key, so retries never create duplicates.
 */
export type OutboxStatus = 'waiting' | 'syncing' | 'failed';
export type OutboxItem = { clientRef: string; userId: string; payload: ReportPayload; createdAt: string; status: OutboxStatus; attempts: number; lastError?: string };
const KEY = 'rq_outbox_v1', DRAFT = 'rq_draft_v1';

const read = <T,>(k: string, fb: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : fb; } catch { return fb; } };
const write = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };

export const newClientRef = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}${Math.random().toString(16).slice(2)}`).replace(/-/g, '');
export const shortRef = (ref: string) => `RQ-${ref.slice(0, 6).toUpperCase()}`;

export const loadOutbox = (userId: string): OutboxItem[] => read<OutboxItem[]>(KEY, []).filter(i => i.userId === userId);
const saveAll = (items: OutboxItem[]) => write(KEY, items);
const allItems = () => read<OutboxItem[]>(KEY, []);

export function enqueue(userId: string, payload: ReportPayload, clientRef: string): OutboxItem {
  const item: OutboxItem = { clientRef, userId, payload, createdAt: new Date().toISOString(), status: 'waiting', attempts: 0 };
  const items = allItems().filter(i => i.clientRef !== clientRef);
  saveAll([item, ...items]);
  return item;
}
export function removeFromOutbox(clientRef: string) { saveAll(allItems().filter(i => i.clientRef !== clientRef)); }
export function updateOutbox(clientRef: string, patch: Partial<OutboxItem>) { saveAll(allItems().map(i => i.clientRef === clientRef ? { ...i, ...patch } : i)); }

export const loadDraft = (userId: string) => read<{ userId: string; form: any; clientRef: string } | null>(DRAFT, null)?.userId === userId ? read<any>(DRAFT, null) : null;
export const saveDraft = (userId: string, form: unknown, clientRef: string) => write(DRAFT, { userId, form, clientRef });
export const clearDraft = () => { try { localStorage.removeItem(DRAFT); } catch { /* ignore */ } };

export type SubmitResult = { kind: 'sent'; incident: any; duplicate: boolean; analysis?: any; possibleDuplicateOf?: string | null } | { kind: 'queued'; item: OutboxItem };

/** Try to send; fall back to the local queue when the network or server is unavailable. */
export async function submitReport(userId: string, payload: ReportPayload, clientRef: string): Promise<SubmitResult> {
  if (!navigator.onLine) return { kind: 'queued', item: enqueue(userId, payload, clientRef) };
  try {
    const r = await api<any>('POST', '/incidents', { ...payload, clientRef });
    return { kind: 'sent', incident: r.incident, duplicate: Boolean(r.duplicateSubmission), analysis: r.analysis, possibleDuplicateOf: r.possibleDuplicateOf };
  } catch (e) {
    if (e instanceof NetworkError || (e instanceof ApiError && (e.status >= 500 || e.status === 429))) return { kind: 'queued', item: enqueue(userId, payload, clientRef) };
    throw e;
  }
}

let running = false;
/** Send queued reports one by one. Stops at the first network problem so ordering and retries stay safe. */
export async function syncOutbox(userId: string, onProgress?: () => void): Promise<{ sent: number; failed: number; remaining: number }> {
  if (running || !navigator.onLine) return { sent: 0, failed: 0, remaining: loadOutbox(userId).length };
  running = true;
  let sent = 0, failed = 0;
  try {
    for (const item of loadOutbox(userId).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (item.status === 'failed') continue;                      // needs the user's attention
      updateOutbox(item.clientRef, { status: 'syncing', attempts: item.attempts + 1 }); onProgress?.();
      try {
        await api('POST', '/incidents', { ...item.payload, clientRef: item.clientRef, reportedAt: item.createdAt });
        removeFromOutbox(item.clientRef); sent++;
      } catch (e) {
        if (e instanceof NetworkError || (e instanceof ApiError && (e.status >= 500 || e.status === 429 || e.status === 401))) {
          updateOutbox(item.clientRef, { status: 'waiting', lastError: e instanceof ApiError && e.status === 401 ? 'Sign in again to send this report.' : 'Still offline or server busy; will retry.' });
          onProgress?.(); break;
        }
        updateOutbox(item.clientRef, { status: 'failed', lastError: e instanceof Error ? e.message : 'Rejected by the server.' }); failed++;
      }
      onProgress?.();
    }
  } finally { running = false; }
  return { sent, failed, remaining: loadOutbox(userId).length };
}
