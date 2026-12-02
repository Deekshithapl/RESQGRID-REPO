import { useState } from 'react';
import { AlertTriangle, Check, Plus, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import { api, errMsg } from '../api';
import type { Allocation, Ctx, Incident, Plan } from '../types';
import { PriorityBadge, PanelTitle, RESOURCE_TYPES, StatusPill, fmt, timeAgo } from '../ui';

type Detail = { incident: Incident; plan: Plan; assessments: any[]; possibleDuplicate?: { id: string; title: string; status: string; locationLabel: string } | null };

export default function CoordinatorPanel({ ctx, d, reload }: { ctx: Ctx; d: Detail; reload: () => Promise<void> }) {
  const i = d.incident;
  const [busy, setBusy] = useState(''); const [note, setNote] = useState(''); const [people, setPeople] = useState(''); const [urgency, setUrgency] = useState('');
  const [override, setOverride] = useState<string>(i.priorityOverride || '');
  const [needs, setNeeds] = useState(d.plan.requirements.map(r => ({ resourceType: r.resourceType, quantity: r.needed })));
  const [closeNote, setCloseNote] = useState(''); const [declineFor, setDeclineFor] = useState<string | null>(null);

  async function act(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try { await fn(); ctx.say(ok); await reload(); await ctx.refresh(); } catch (e) { ctx.fail(errMsg(e)); } finally { setBusy(''); }
  }
  const review = (decision: 'Verified' | 'Rejected' | 'Under review') => act(`review-${decision}`, () => api('POST', `/incidents/${i.id}/review`, {
    decision, note: note || undefined, priorityOverride: override === (i.priorityOverride || '') ? undefined : (override || null),
    ...(people !== '' ? { peopleAffected: Number(people) } : {}), ...(urgency !== '' ? { urgency: Number(urgency) } : {}) }), `Report marked ${decision.toLowerCase()}.`);
  const recs = d.plan.allocations.filter(a => a.status === 'Recommended');
  const others = d.plan.allocations.filter(a => a.status !== 'Recommended');
  const open = !['Resolved', 'Closed', 'Rejected'].includes(i.status);

  return <>
    {d.possibleDuplicate && <div className="notice warn"><AlertTriangle size={16} /><span>May duplicate <b>{d.possibleDuplicate.title}</b> ({d.possibleDuplicate.locationLabel}, {d.possibleDuplicate.status}). Compare before allocating twice.</span></div>}

    <section className="panel"><PanelTitle title="Coordinator review" subtitle="Human review is required. Verify, reject or keep under review, and correct anything the reporter got wrong." />
      <div className="form-grid">
        <label className="span-two">Note <span>(visible to the reporter)</span><textarea rows={2} maxLength={1000} value={note} onChange={e => setNote(e.target.value)} placeholder="What you checked, or what is still needed" /></label>
        <label>Priority override<select value={override} onChange={e => setOverride(e.target.value)}><option value="">No override (use calculated)</option>{['Critical', 'High', 'Moderate', 'Low'].map(x => <option key={x}>{x}</option>)}</select></label>
        <div className="form-two"><label>People affected<input type="number" min={0} value={people} placeholder={String(i.peopleAffected)} onChange={e => setPeople(e.target.value)} /></label><label>Urgency<input type="number" min={1} max={10} value={urgency} placeholder={String(i.urgency)} onChange={e => setUrgency(e.target.value)} /></label></div>
      </div>
      <p className="muted-line">Entering “People affected” marks the figure as coordinator-confirmed and refreshes the estimated needs.</p>
      <div className="row-gap">
        <button className="btn primary" disabled={!!busy} onClick={() => review('Verified')}><Check size={15} /> Verify</button>
        <button className="btn ghost" disabled={!!busy} onClick={() => review('Under review')}>Keep under review</button>
        <button className="btn danger" disabled={!!busy} onClick={() => { if (confirm('Reject this report? Any held resources will be released.')) void review('Rejected'); }}><X size={15} /> Reject</button>
        <button className="btn ghost" disabled={!!busy} onClick={() => act('reassess', () => api('POST', `/incidents/${i.id}/reassess`), 'Priority reassessed with the latest information.')}><RefreshCw size={14} /> Reassess</button>
      </div></section>

    {open && <section className="panel"><PanelTitle title="Resource requirements" subtitle="Estimated from the category and people affected. Edit them to match what the incident really needs." />
      <div className="needs-editor">{needs.map((n, k) => <div className="need-row" key={k}>
        <select value={n.resourceType} onChange={e => setNeeds(needs.map((x, j) => j === k ? { ...x, resourceType: e.target.value } : x))}>{RESOURCE_TYPES.map(t => <option key={t}>{t}</option>)}</select>
        <input type="number" min={1} value={n.quantity} onChange={e => setNeeds(needs.map((x, j) => j === k ? { ...x, quantity: Number(e.target.value) } : x))} />
        <button className="icon-button" title="Remove" onClick={() => setNeeds(needs.filter((_, j) => j !== k))}><Trash2 size={14} /></button></div>)}
        <div className="row-gap"><button className="btn ghost" onClick={() => setNeeds([...needs, { resourceType: RESOURCE_TYPES.find(t => !needs.some(n => n.resourceType === t)) || 'Other', quantity: 1 }])}><Plus size={14} /> Add requirement</button>
          <button className="btn ghost" disabled={!!busy} onClick={() => act('needs', () => api('PUT', `/incidents/${i.id}/needs`, { needs }), 'Requirements saved. Old recommendations were cleared.')}>Save requirements</button></div></div>

      <table className="req-table"><thead><tr><th>Resource</th><th>Needed</th><th>Committed</th><th>Recommended</th><th>Available nearby</th><th>Unmet</th></tr></thead>
        <tbody>{d.plan.requirements.map(r => <tr key={r.resourceType} className={r.unmet > 0 ? 'unmet' : ''}><td>{r.resourceType}{r.source === 'ESTIMATE' && <small> (estimate)</small>}</td><td>{r.needed}</td><td>{r.committed}</td><td>{r.planned}</td><td>{r.availableNearby} / {r.needed}</td><td><b>{r.unmet}</b></td></tr>)}</tbody></table>
      {d.plan.unmet.length > 0 && <div className="notice warn"><AlertTriangle size={16} /><span><b>Unmet needs:</b> {d.plan.unmet.map(u => `${u.quantity} × ${u.resourceType}`).join(', ')}. Consider asking providers to update stock or widening the search.</span></div>}
      <div className="row-gap"><button className="btn primary" disabled={!!busy || !['Verified', 'Allocated', 'Responding', 'Under review', 'Reported'].includes(i.status)} onClick={() => act('recommend', () => api('POST', `/incidents/${i.id}/recommend`), 'Recommendation generated. Review each line before approving.')}>{busy === 'recommend' ? 'Calculating…' : 'Generate recommendation'}</button>
        {i.verificationStatus !== 'Verified' && <small className="warn-text">This report is not verified yet. Approve resources only if you accept that risk.</small>}</div>
    </section>}

    {recs.length > 0 && <section className="panel"><PanelTitle title="Recommended resources" subtitle="Ranked by suitability, distance, real availability, verification, inventory freshness, capacity and existing assignments. Nothing is reserved until you approve." />
      <div className="rec-list">{recs.map((a, idx) => <RecCard key={a.id} a={a} rank={idx + 1} busy={!!busy}
        onApprove={() => act(`ap-${a.id}`, () => api('POST', `/allocations/${a.id}/approve`), 'Approved. Units reserved and the provider notified.')}
        onReject={() => act(`rj-${a.id}`, () => api('POST', `/allocations/${a.id}/status`, { status: 'Rejected' }), 'Recommendation rejected.')} />)}</div></section>}

    {others.length > 0 && <section className="panel"><PanelTitle title="Requests and progress" subtitle="Status updates from providers appear here and to the reporter." />
      {others.map(a => <div className="alloc-row" key={a.id}><div><b>{a.quantity} × {a.resourceType}</b> <small>{a.providerName}{a.reserved ? ' · units reserved' : ''}{a.declineReason ? ` · ${a.declineReason}` : ''}</small><small>Updated {timeAgo(a.updatedAt)}</small></div>
        <div className="row-gap"><StatusPill status={a.status} />{['Approved', 'Accepted', 'En route', 'Arrived'].includes(a.status) && (declineFor === a.id ? <><button className="btn danger" onClick={() => { setDeclineFor(null); void act(`cx-${a.id}`, () => api('POST', `/allocations/${a.id}/status`, { status: 'Cancelled', reason: 'Cancelled by coordinator' }), 'Request cancelled and units released.'); }}>Confirm cancel</button><button className="btn ghost" onClick={() => setDeclineFor(null)}>Keep</button></> : <button className="btn ghost" onClick={() => setDeclineFor(a.id)}>Cancel request</button>)}</div></div>)}</section>}

    {d.assessments.length > 0 && <section className="panel"><PanelTitle title="Assessment history" subtitle="Priority is recalculated whenever new information arrives." />
      <ul className="history-list">{d.assessments.map(a => <li key={a.id}><PriorityBadge level={a.level} /> <b>{a.score}/100</b> · confidence {a.confidence}<small>{a.reason} · {fmt(a.createdAt)}</small></li>)}</ul></section>}

    {open && <section className="panel"><PanelTitle title="Close this incident" subtitle="Resolving or closing releases any units still held for it." />
      <div className="inline-form single"><label>Closing note <span>(optional)</span><input value={closeNote} maxLength={500} onChange={e => setCloseNote(e.target.value)} /></label>
        <div className="row-gap"><button className="btn primary" disabled={!!busy} onClick={() => act('resolve', () => api('PATCH', `/incidents/${i.id}/status`, { status: 'Resolved', note: closeNote || undefined }), 'Incident resolved.')}><ShieldCheck size={15} /> Mark resolved</button>
          <button className="btn ghost" disabled={!!busy} onClick={() => act('close', () => api('PATCH', `/incidents/${i.id}/status`, { status: 'Closed', note: closeNote || undefined }), 'Incident closed.')}>Close</button></div></div></section>}
  </>;
}

function RecCard({ a, rank, busy, onApprove, onReject }: { a: Allocation; rank: number; busy: boolean; onApprove: () => void; onReject: () => void }) {
  const r = a.rationale || {};
  return <article className="rec-card"><div className="rec-head"><span className="rank">#{rank}</span><div><b>{a.providerName}</b><small>{a.quantity} × {a.resourceType} · match score {a.score ?? '—'}</small></div>{a.providerVerified ? <span className="badge ver-verified">Verified provider</span> : <span className="badge ver-unverified">Unverified</span>}</div>
    <div className="rec-meta"><span>{r.distanceKm} km</span><span>≈ {r.etaMinutes} min</span><span>{r.etaMode === 'ROAD_ROUTE_OSRM' ? 'road route' : 'straight-line estimate'}</span><span>{r.availableAtPlanTime} available when planned</span></div>
    <ul className="plain-list">{(r.reasons || []).map((x: string, k: number) => <li key={k}>{x}</li>)}</ul>
    {(r.warnings || []).length > 0 && <ul className="warn-list">{r.warnings.map((x: string, k: number) => <li key={k}><AlertTriangle size={13} />{x}</li>)}</ul>}
    <details><summary>Score breakdown</summary><ul className="plain-list">{(r.breakdown || []).map((b: any, k: number) => <li key={k}>{b.label}: <b>{b.points > 0 ? '+' : ''}{b.points}</b></li>)}</ul></details>
    <div className="row-gap"><button className="btn primary" disabled={busy} onClick={onApprove}>Approve and reserve</button><button className="btn ghost" disabled={busy} onClick={onReject}>Reject</button></div></article>;
}
