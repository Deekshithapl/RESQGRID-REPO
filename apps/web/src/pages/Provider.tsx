import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, MapPin, Package, Plus, RefreshCw, Truck } from 'lucide-react';
import { api, errMsg } from '../api';
import type { Allocation, Ctx, Provider } from '../types';
import { Empty, PROVIDER_TYPES, PanelTitle, RESOURCE_TYPES, SafetyNote, StatusPill, fmt, timeAgo } from '../ui';

const isStale = (iso?: string | null, iso2?: string | null) => Math.max(iso ? +new Date(iso) : 0, iso2 ? +new Date(iso2) : 0) < Date.now() - 86_400_000;

/** Public directory of providers and their (self-reported) stock. */
export function Directory({ ctx }: { ctx: Ctx }) {
  return <><div className="section-heading"><div><h2>Community resource directory</h2><p>Stock is provider-reported. “Free” means not yet reserved for an incident.</p></div><span className="soft-pill">{ctx.providers.reduce((s, p) => s + p.resources.length, 0)} inventory lines</span></div>
    <div className="resource-grid">{ctx.providers.map(p => <article className="resource-card" key={p.id}><div className="resource-top"><span className="resource-icon"><Truck size={19} /></span><span className={`status-tag ${p.verified ? 'verified' : ''}`}>{p.verified ? 'Verified' : 'Unverified'}</span></div><h3>{p.name}</h3><p>{p.providerType}</p>
      {p.resources.map(r => <div className="stock-row" key={r.id}><div><span>{r.resourceType}</span><b>{r.quantityAvailable} free <small>/ {r.quantityTotal}{r.quantityReserved ? ` · ${r.quantityReserved} reserved` : ''}</small></b></div><div className="stock-bar"><i style={{ width: `${r.quantityTotal ? Math.min(100, r.quantityAvailable / r.quantityTotal * 100) : 0}%` }} /></div><small className={`timestamp ${isStale(r.updatedAt, r.lastVerifiedAt) ? 'warn-text' : ''}`}>Updated {timeAgo(r.lastVerifiedAt || r.updatedAt)}{isStale(r.updatedAt, r.lastVerifiedAt) ? ' · may be out of date' : ''}</small></div>)}
      <a className="map-link" href={`https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=15/${p.lat}/${p.lon}`} target="_blank" rel="noreferrer"><MapPin size={14} /> View location</a></article>)}</div>
    {!ctx.providers.length && <Empty icon={<Truck />} title="No providers listed" text="Providers appear here after they register." />}<SafetyNote /></>;
}

/** The signed-in provider's own profile and shared inventory. */
export function MyResources({ ctx }: { ctx: Ctx }) {
  const [me, setMe] = useState<{ provider: Provider & { contactName?: string; contactPhone?: string }; stats: any; events: any[] } | null>(null);
  const [edits, setEdits] = useState<Record<string, { total: number; avail: number }>>({}); const [nr, setNr] = useState({ resourceType: 'Ambulance', quantityTotal: 1, quantityAvailable: 1 });
  const [prof, setProf] = useState<any>(null); const [busy, setBusy] = useState('');
  const load = useCallback(async () => { try { const r = await api<any>('GET', '/provider/me'); setMe(r); setEdits({}); setProf((p: any) => p ?? { name: r.provider.name, providerType: r.provider.providerType, contactName: r.provider.contactName || '', contactPhone: r.provider.contactPhone || '', lat: r.provider.lat, lon: r.provider.lon }); } catch (e) { ctx.fail(errMsg(e)); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [load]);
  async function act(key: string, fn: () => Promise<unknown>, ok: string) { setBusy(key); try { await fn(); ctx.say(ok); await load(); await ctx.refresh(); } catch (e) { ctx.fail(errMsg(e)); } finally { setBusy(''); } }
  if (!me) return <p className="muted-line">Loading your provider account…</p>;
  const p = me.provider;
  return <>
    <section className="panel"><div className="summary-head"><div><span className="eyebrow">YOUR PROVIDER LISTING</span><h3>{p.name}</h3><p>{p.providerType}</p></div><span className={`status-tag ${p.verified ? 'verified' : ''}`}>{p.verified ? `Verified ${p.verifiedAt ? timeAgo(p.verifiedAt) : ''}` : 'Awaiting coordinator verification'}</span></div>
      <details><summary>Edit profile and location</summary>{prof && <form className="form-grid" onSubmit={e => { e.preventDefault(); void act('prof', () => api('PUT', '/provider/me', { ...prof, lat: Number(prof.lat), lon: Number(prof.lon) }), 'Profile saved. Changing name, type or location requires re-verification.'); }}>
        <label>Name<input required value={prof.name} onChange={e => setProf({ ...prof, name: e.target.value })} /></label><label>Type<select value={prof.providerType} onChange={e => setProf({ ...prof, providerType: e.target.value })}>{PROVIDER_TYPES.map(x => <option key={x}>{x}</option>)}</select></label>
        <label>Contact name<input value={prof.contactName} onChange={e => setProf({ ...prof, contactName: e.target.value })} /></label><label>Contact phone<input value={prof.contactPhone} onChange={e => setProf({ ...prof, contactPhone: e.target.value })} /></label>
        <label>Latitude<input type="number" step="any" required value={prof.lat} onChange={e => setProf({ ...prof, lat: e.target.value })} /></label><label>Longitude<input type="number" step="any" required value={prof.lon} onChange={e => setProf({ ...prof, lon: e.target.value })} /></label>
        <button className="btn primary span-two" disabled={busy === 'prof'}>Save profile</button></form>}</details></section>

    <section className="panel"><PanelTitle title="Shared inventory" subtitle="These numbers are what coordinators see. “Available” = units free to assign now. Units reserved for approved requests are tracked separately and return to Available when a request ends." />
      <div className="table-scroll"><table className="req-table"><thead><tr><th>Resource</th><th>Total</th><th>Available (free)</th><th>Reserved</th><th>Last confirmed</th><th /></tr></thead><tbody>
        {p.resources.map(r => { const e = edits[r.id] ?? { total: r.quantityTotal, avail: r.quantityAvailable }; const dirty = e.total !== r.quantityTotal || e.avail !== r.quantityAvailable; const stale = isStale(r.updatedAt, r.lastVerifiedAt);
          return <tr key={r.id}><td>{r.resourceType}</td><td><input type="number" min={0} value={e.total} onChange={ev => setEdits({ ...edits, [r.id]: { ...e, total: Number(ev.target.value) } })} /></td><td><input type="number" min={0} value={e.avail} onChange={ev => setEdits({ ...edits, [r.id]: { ...e, avail: Number(ev.target.value) } })} /></td><td>{r.quantityReserved}</td><td className={stale ? 'warn-text' : ''}>{timeAgo(r.lastVerifiedAt || r.updatedAt)}{stale && ' · update needed'}</td>
            <td className="row-gap"><button className="btn primary small" disabled={!dirty || !!busy} onClick={() => act(`s-${r.id}`, () => api('PUT', `/provider/resources/${r.id}`, { quantityTotal: e.total, quantityAvailable: e.avail }), 'Inventory updated for everyone.')}>Save</button><button className="btn ghost small" disabled={!!busy} onClick={() => act(`c-${r.id}`, () => api('POST', `/provider/resources/${r.id}/confirm`), 'Availability confirmed.')}><CheckCircle2 size={13} /> Confirm</button></td></tr>; })}</tbody></table></div>
      {!p.resources.length && <Empty icon={<Package />} title="No inventory yet" text="Add your first resource below." />}
      <form className="inline-form" onSubmit={e => { e.preventDefault(); void act('add', () => api('POST', '/provider/resources', nr), 'Resource saved.'); }}>
        <label>Add or overwrite a resource<select value={nr.resourceType} onChange={e => setNr({ ...nr, resourceType: e.target.value })}>{RESOURCE_TYPES.map(x => <option key={x}>{x}</option>)}</select></label>
        <label>Total<input type="number" min={0} value={nr.quantityTotal} onChange={e => setNr({ ...nr, quantityTotal: Number(e.target.value) })} /></label><label>Available<input type="number" min={0} value={nr.quantityAvailable} onChange={e => setNr({ ...nr, quantityAvailable: Number(e.target.value) })} /></label><button className="btn primary"><Plus size={14} /> Save</button></form></section>

    {me.events.length > 0 && <section className="panel"><PanelTitle title="Inventory history" subtitle="Automatic adjustments (reservations and releases) are logged with your own edits." />
      <ul className="history-list">{me.events.map(e => <li key={e.id}><b>{e.resourceType}</b>: {e.reason}<small>free {e.availableBefore} → {e.availableAfter} · reserved {e.reservedBefore} → {e.reservedAfter} · {fmt(e.createdAt)}</small></li>)}</ul></section>}<SafetyNote /></>;
}

/** Requests coordinators have approved for this provider. */
export function Requests({ ctx }: { ctx: Ctx }) {
  const [items, setItems] = useState<Allocation[] | null>(null); const [reasonFor, setReasonFor] = useState<{ id: string; status: 'Rejected' | 'Cancelled' } | null>(null); const [reason, setReason] = useState(''); const [busy, setBusy] = useState('');
  const load = useCallback(async () => { try { setItems((await api<{ items: Allocation[] }>('GET', '/allocations')).items); } catch (e) { ctx.fail(errMsg(e)); if (items === null) setItems([]); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); const t = setInterval(() => document.visibilityState === 'visible' && void load(), 15000); return () => clearInterval(t); }, [load]);
  async function set(a: Allocation, status: string, why?: string) { setBusy(a.id); try { await api('POST', `/allocations/${a.id}/status`, { status, reason: why }); ctx.say(`Request marked ${status.toLowerCase()}.`); setReasonFor(null); setReason(''); await load(); await ctx.refresh(); } catch (e) { ctx.fail(errMsg(e)); } finally { setBusy(''); } }
  const next: Record<string, [string, string] | undefined> = { Approved: ['Accepted', 'Accept request'], Accepted: ['En route', 'Mark en route'], 'En route': ['Arrived', 'Mark arrived'], Arrived: ['Completed', 'Mark completed'] };
  const active = (items || []).filter(a => !['Completed', 'Cancelled', 'Rejected'].includes(a.status));
  return <><div className="section-heading"><div><h2>Resource requests</h2><p>Approved by a coordinator for your resources. Accept only what you can actually provide.</p></div><div className="row-gap"><span className="soft-pill">{active.length} active</span><button className="icon-button" onClick={() => void load()} title="Refresh"><RefreshCw size={16} /></button></div></div>
    {items === null ? <p className="muted-line">Loading…</p> : items.length === 0 ? <Empty icon={<Truck />} title="No requests yet" text="When a coordinator approves a request for your resources it appears here and you are notified." /> :
      <div className="report-summary-list">{items.map(a => <article className="panel report-summary" key={a.id}>
        <div className="summary-head"><div><span className="eyebrow">REQUEST</span><h3>{a.quantity} × {a.resourceType}</h3><p>{a.incidentTitle} · {a.locationLabel}</p></div><StatusPill status={a.status} /></div>
        <div className="summary-metrics"><div><small>Incident</small><b>{a.incidentType}</b></div><div><small>Priority</small><b>{a.priorityLevel || '—'}</b></div><div><small>Est. travel</small><b>{a.rationale?.etaMinutes ? `${a.rationale.etaMinutes} min` : '—'}</b></div><div><small>Requested</small><b>{timeAgo(a.approvedAt)}</b></div></div>
        {a.incidentLat != null && <a className="map-link" href={`https://www.openstreetmap.org/?mlat=${a.incidentLat}&mlon=${a.incidentLon}#map=16/${a.incidentLat}/${a.incidentLon}`} target="_blank" rel="noreferrer"><MapPin size={14} /> Incident location ↗</a>}
        {a.declineReason && <p className="muted-line">Reason recorded: {a.declineReason}</p>}
        {reasonFor?.id === a.id ? <div className="inline-form single"><label>Reason (required)<input value={reason} onChange={e => setReason(e.target.value)} autoFocus /></label><div className="row-gap"><button className="btn danger" disabled={reason.trim().length < 3 || busy === a.id} onClick={() => void set(a, reasonFor.status, reason)}>Confirm {reasonFor.status === 'Rejected' ? 'decline' : 'cancel'}</button><button className="btn ghost" onClick={() => setReasonFor(null)}>Back</button></div></div>
          : <div className="row-gap">{next[a.status] && <button className="btn primary" disabled={busy === a.id} onClick={() => void set(a, next[a.status]![0])}>{next[a.status]![1]}</button>}
            {a.status === 'Approved' && <button className="btn ghost" onClick={() => setReasonFor({ id: a.id, status: 'Rejected' })}>Decline</button>}
            {['Accepted', 'En route', 'Arrived'].includes(a.status) && <button className="btn ghost" onClick={() => setReasonFor({ id: a.id, status: 'Cancelled' })}>Cannot continue</button>}</div>}
        {a.status === 'Approved' && <div className="form-notice"><AlertTriangle size={15} /><span>These units are reserved for this request until you respond.</span></div>}</article>)}</div>}<SafetyNote /></>;
}
