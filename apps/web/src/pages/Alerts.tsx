import React, { useEffect, useState } from 'react';
import { AlertTriangle, Bell, CheckCircle2, Megaphone } from 'lucide-react';
import { api, errMsg } from '../api';
import type { Announcement, Ctx, Notification } from '../types';
import { Empty, PriorityBadge, SafetyNote, byPriority, fmt, isOpen, levelOf, timeAgo } from '../ui';

export function Alerts({ ctx }: { ctx: Ctx }) {
  const [anns, setAnns] = useState<Announcement[]>([]); const [f, setF] = useState({ title: '', body: '', areaLabel: '', hours: 24 }); const [busy, setBusy] = useState(false);
  const load = () => api<{ items: Announcement[] }>('GET', '/announcements').then(r => setAnns(r.items)).catch(() => undefined);
  useEffect(() => { void load(); }, []);
  async function post(e: React.FormEvent) { e.preventDefault(); setBusy(true); try { await api('POST', '/announcements', { title: f.title, body: f.body, areaLabel: f.areaLabel, expiresInHours: Number(f.hours) }); ctx.say('Announcement sent to all users.'); setF({ title: '', body: '', areaLabel: '', hours: 24 }); await load(); } catch (x) { ctx.fail(errMsg(x)); } finally { setBusy(false); } }
  const open = ctx.incidents.filter(isOpen).sort(byPriority);
  return <><div className="alert-intro"><Bell size={22} /><div><h2>Safety awareness feed</h2><p>Coordinator announcements and open incidents. These are not official government warnings.</p></div></div>
    {ctx.user.role === 'coordinator' && <section className="panel"><h3 className="mini-title"><Megaphone size={16} /> Send a safety announcement</h3><form className="form-grid" onSubmit={post}>
      <label>Title<input required minLength={3} maxLength={140} value={f.title} onChange={e => setF({ ...f, title: e.target.value })} /></label><label>Area <span>(optional)</span><input value={f.areaLabel} maxLength={160} onChange={e => setF({ ...f, areaLabel: e.target.value })} placeholder="e.g. Indiranagar and nearby" /></label>
      <label className="span-two">Message<textarea required rows={3} maxLength={1500} value={f.body} onChange={e => setF({ ...f, body: e.target.value })} /></label><label>Visible for (hours)<input type="number" min={1} max={336} value={f.hours} onChange={e => setF({ ...f, hours: Number(e.target.value) })} /></label>
      <button className="btn primary" disabled={busy}>Send to everyone</button></form></section>}
    {anns.map(a => <article className="alert-card high" key={a.id}><span className="alert-icon"><Megaphone size={19} /></span><div className="alert-content"><div className="alert-meta"><span>Announcement</span>{a.areaLabel && <span>{a.areaLabel}</span>}<span>{timeAgo(a.createdAt)}</span></div><h3>{a.title}</h3><p>{a.body}</p></div></article>)}
    <h3 className="mini-title">Open incidents</h3>
    {open.length ? <div className="alert-list">{open.map(i => <article className={`alert-card ${['Critical', 'High'].includes(levelOf(i) || '') ? 'high' : ''}`} key={i.id} onClick={() => ctx.openIncident(i.id)} style={{ cursor: 'pointer' }}><span className="alert-icon"><AlertTriangle size={19} /></span><div className="alert-content"><div className="alert-meta"><span>{i.incidentType}</span><span>{i.status}</span><span>{i.verificationStatus}</span></div><h3>{i.title}</h3><p>{i.locationLabel} · {i.peopleAffected} people affected (reported)</p></div><PriorityBadge level={levelOf(i)} /></article>)}</div> : <Empty icon={<CheckCircle2 />} title="No open incidents" text="No open incident reports are currently available." />}<SafetyNote /></>;
}

export function Notifications({ ctx, items, unread, markRead, markAll, reload }: { ctx: Ctx; items: Notification[]; unread: number; markRead: (ids: string[]) => void; markAll: () => void; reload: () => void }) {
  useEffect(() => { reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  function open(n: Notification) {
    markRead([n.id]);
    if (n.incidentId) ctx.openIncident(n.incidentId); else if (n.type.startsWith('provider_') || n.type === 'inventory_update_required') ctx.go(ctx.user.role === 'provider' ? 'My Resources' : 'Providers'); else if (n.type === 'announcement') ctx.go('Safety Alerts');
  }
  return <><div className="section-heading"><div><h2>Notifications</h2><p>{unread ? `${unread} unread` : 'You are all caught up.'}</p></div><button className="btn ghost" disabled={!unread} onClick={markAll}>Mark all as read</button></div>
    {items.length ? <div className="notif-list">{items.map(n => <article key={n.id} className={`notif ${n.readAt ? '' : 'unread'}`} onClick={() => open(n)}><span className="dot" /><div><b>{n.title}</b><p>{n.body}</p><small>{fmt(n.createdAt)}</small></div></article>)}</div> : <Empty icon={<Bell />} title="No notifications" text="Updates about your reports, requests and announcements appear here." />}</>;
}
