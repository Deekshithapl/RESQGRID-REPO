import { useEffect, useState } from 'react';
import { Check, Eye, Layers, ShieldCheck, Truck } from 'lucide-react';
import { api, errMsg } from '../api';
import type { Allocation, Ctx } from '../types';
import { ConfBadge, Empty, PanelTitle, PriorityBadge, SafetyNote, StatusPill, VerifBadge, byPriority, isOpen, levelOf, timeAgo } from '../ui';

export function ReviewQueue({ ctx }: { ctx: Ctx }) {
  const [filter, setFilter] = useState<'review' | 'open' | 'all'>('review'); const [clusters, setClusters] = useState<any[]>([]);
  useEffect(() => { api<{ items: any[] }>('GET', '/clusters').then(r => setClusters(r.items)).catch(() => undefined); }, [ctx.incidents]);
  const rows = ctx.incidents.filter(i => filter === 'all' ? true : isOpen(i) && (filter === 'open' || i.reviewStatus === 'Needs review')).sort(byPriority);
  return <><div className="section-heading"><div><h2>Review queue</h2><p>Highest priority first. Open a report to verify it, edit needs and approve resources.</p></div>
    <select value={filter} onChange={e => setFilter(e.target.value as any)}><option value="review">Needs review</option><option value="open">All open</option><option value="all">Everything incl. closed</option></select></div>
    {clusters.length > 0 && <section className="panel"><PanelTitle title="Possible incident clusters" subtitle="Several reports of the same type close together. Check whether they describe one incident." />
      {clusters.slice(0, 5).map(c => <div className="compact-row clickable" key={c.key} onClick={() => ctx.openIncident(c.incidentIds[0])}><Layers size={16} /><div><b>{c.count} × {c.type}</b><small>{c.distinctReporters} distinct reporter(s) · radius ≈ {c.radiusKm.toFixed(1)} km · highest score {c.maxScore}</small></div><span className="badge muted">Review</span></div>)}</section>}
    {rows.length ? <div className="queue">{rows.map(i => <article className="queue-row" key={i.id} onClick={() => ctx.openIncident(i.id)}><div className="q-main"><b>{i.title}</b><small>{i.incidentType} · {i.locationLabel} · {timeAgo(i.createdAt)}{i.possibleDuplicateOf ? ' · possible duplicate' : ''}</small></div>
      <div className="q-badges"><PriorityBadge level={levelOf(i)} overridden={Boolean(i.priorityOverride)} /><VerifBadge status={i.verificationStatus} /><ConfBadge label={i.confidenceLabel} /><span className="badge muted">{i.confirmations} confirm · {i.evidenceCount} photo</span>{i.reviewStatus === 'Needs review' && isOpen(i) && <span className="badge st-waiting"><Eye size={11} /> needs review</span>}</div></article>)}</div>
      : <Empty icon={<Check />} title="Nothing waiting" text="No reports match this filter." />}<SafetyNote /></>;
}

export function Allocations({ ctx }: { ctx: Ctx }) {
  const [items, setItems] = useState<Allocation[] | null>(null); const [status, setStatus] = useState('');
  useEffect(() => { let on = true; const load = () => api<{ items: Allocation[] }>('GET', `/allocations${status ? `?status=${encodeURIComponent(status)}` : ''}`).then(r => on && setItems(r.items)).catch(e => ctx.fail(errMsg(e))); void load(); const t = setInterval(load, 15000); return () => { on = false; clearInterval(t); }; }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  return <><div className="section-heading"><div><h2>Allocations</h2><p>Every approved request and its live status.</p></div><select value={status} onChange={e => setStatus(e.target.value)}><option value="">All approved / in progress</option>{['Recommended', 'Approved', 'Accepted', 'En route', 'Arrived', 'Completed', 'Rejected', 'Cancelled'].map(s => <option key={s}>{s}</option>)}</select></div>
    {items === null ? <p className="muted-line">Loading…</p> : items.length === 0 ? <Empty icon={<Truck />} title="No allocations" text="Approved requests will appear here." /> :
      <div className="queue">{items.map(a => <article className="queue-row" key={a.id} onClick={() => ctx.openIncident(a.incidentId)}><div className="q-main"><b>{a.quantity} × {a.resourceType} · {a.providerName}</b><small>{a.incidentTitle} · {a.locationLabel} · updated {timeAgo(a.updatedAt)}{a.declineReason ? ` · ${a.declineReason}` : ''}</small></div><div className="q-badges"><StatusPill status={a.status} />{a.reserved && <span className="badge muted">units reserved</span>}{a.priorityLevel && <PriorityBadge level={a.priorityLevel} />}</div></article>)}</div>}</>;
}

export function ProvidersAdmin({ ctx }: { ctx: Ctx }) {
  const [busy, setBusy] = useState('');
  async function verify(id: string, verified: boolean) { setBusy(id); try { await api('PATCH', `/providers/${id}/verify`, { verified }); ctx.say(verified ? 'Provider verified.' : 'Verification removed.'); await ctx.refresh(); } catch (e) { ctx.fail(errMsg(e)); } finally { setBusy(''); } }
  return <><div className="section-heading"><div><h2>Providers</h2><p>Verify listings before relying on their inventory. Unverified providers rank lower in recommendations.</p></div></div>
    <div className="queue">{ctx.providers.map(p => <article className="queue-row static" key={p.id}><div className="q-main"><b>{p.name}</b><small>{p.providerType}{p.contactName ? ` · ${p.contactName}` : ''}{p.contactPhone ? ` · ${p.contactPhone}` : ''}</small>
      <small>{p.resources.map(r => `${r.resourceType} ${r.quantityAvailable}/${r.quantityTotal}${r.quantityReserved ? ` (+${r.quantityReserved} reserved)` : ''}`).join(' · ') || 'No inventory'}</small></div>
      <div className="q-badges"><span className={`badge ${p.verified ? 'ver-verified' : 'ver-unverified'}`}>{p.verified ? 'Verified' : 'Unverified'}</span><button className={`btn ${p.verified ? 'ghost' : 'primary'} small`} disabled={busy === p.id} onClick={() => void verify(p.id, !p.verified)}><ShieldCheck size={13} /> {p.verified ? 'Remove verification' : 'Verify'}</button></div></article>)}</div></>;
}
