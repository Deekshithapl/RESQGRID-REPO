import { useEffect, useState } from 'react';
import { CheckCircle2, ClipboardList, Clock3, Plus, RefreshCw, Trash2, WifiOff } from 'lucide-react';
import { api, errMsg } from '../api';
import { loadOutbox, removeFromOutbox, shortRef, updateOutbox } from '../offline';
import type { Ctx, Incident } from '../types';
import { ConfBadge, Empty, PriorityBadge, SafetyNote, StatusPill, VerifBadge, fmt, levelOf } from '../ui';

type Row = Incident & { allocations: { id: string; resourceType: string; quantity: number; status: string; providerName: string; etaMinutes: number | null; distanceKm: number | null; updatedAt: string }[]; history: { event: string; toStatus: string | null; actorRole: string; note: string | null; createdAt: string }[] };

export default function MyReports({ ctx }: { ctx: Ctx }) {
  const [rows, setRows] = useState<Row[] | null>(null); const [tick, setTick] = useState(0);
  const outbox = loadOutbox(ctx.user.id);
  async function load() { try { setRows((await api<{ items: Row[] }>('GET', '/my/reports')).items); } catch (e) { if (rows === null) setRows([]); ctx.fail(errMsg(e)); } }
  useEffect(() => { void load(); }, [ctx.incidents, tick]);
  useEffect(() => { setTick(t => t + 1); }, [ctx.outboxCount]);

  return <><div className="section-heading"><div><h2>Your reports</h2><p>Follow each report from submission to verification and resource response.</p></div>
    <div className="row-gap"><button className="btn ghost" onClick={() => { void ctx.refresh(); setTick(t => t + 1); }}><RefreshCw size={15} /> Refresh</button><button className="btn primary" onClick={() => ctx.go('Report Emergency')}><Plus size={16} /> New report</button></div></div>

    {outbox.map(o => <article className="panel report-summary queued" key={o.clientRef}>
      <div className="summary-head"><div><span className="eyebrow">REPORT #{shortRef(o.clientRef)}</span><h3>{o.payload.title}</h3><p>{o.payload.incidentType} · {o.payload.locationLabel}</p></div>
        <span className={`badge ${o.status === 'failed' ? 'prio-critical' : 'st-waiting'}`}>{o.status === 'failed' ? 'Needs attention' : o.status === 'syncing' ? 'Sending…' : 'Waiting to synchronize'}</span></div>
      <div className="notice offline"><WifiOff size={16} /><span><b>{o.status === 'failed' ? 'The server rejected this report.' : 'Saved on this device only.'}</b> {o.status === 'failed' ? o.lastError : 'Responders have not received it yet. It will be submitted automatically when the connection returns.'} Written {fmt(o.createdAt)}.</span></div>
      <div className="row-gap">{ctx.online && o.status !== 'failed' && <button className="btn primary" onClick={() => void ctx.syncNow()}>Send now</button>}
        {o.status === 'failed' && <button className="btn ghost" onClick={() => { updateOutbox(o.clientRef, { status: 'waiting', lastError: undefined }); ctx.bumpOutbox(); void ctx.syncNow(); }}>Retry</button>}
        <button className="btn ghost" onClick={() => { removeFromOutbox(o.clientRef); ctx.bumpOutbox(); }}><Trash2 size={14} /> Discard</button></div></article>)}

    {rows === null ? <p className="muted-line">Loading…</p> : rows.length === 0 && outbox.length === 0 ? <Empty icon={<ClipboardList />} title="No reports yet" text="Reports you submit will appear here with their live status." action={<button className="btn primary" onClick={() => ctx.go('Report Emergency')}>Report an incident</button>} />
      : <div className="report-summary-list">{rows.map(r => <article className="panel report-summary" key={r.id}>
        <div className="summary-head"><div><span className="eyebrow">REPORT #{shortRef(r.id.replace(/-/g, ''))}</span><h3>{r.title}</h3><p>{r.incidentType} · {r.locationLabel}</p></div><div className="assess-badges"><PriorityBadge level={levelOf(r)} /><VerifBadge status={r.verificationStatus} /></div></div>
        <ol className="stepper">
          <Step done label="Submitted" detail={fmt(r.reportedAt)} />
          <Step done={r.verificationStatus === 'Verified'} bad={r.verificationStatus === 'Rejected'} label={r.verificationStatus === 'Rejected' ? 'Not accepted' : r.verificationStatus === 'Verified' ? 'Verified' : 'Awaiting verification'} detail={`${r.confirmations} community confirmation(s)${r.disputes ? `, ${r.disputes} dispute(s)` : ''}`} />
          <Step done={r.reviewStatus === 'Reviewed'} label="Coordinator review" detail={r.reviewStatus === 'Reviewed' ? fmt(r.reviewedAt) : 'Pending'} />
          <Step done={r.allocations.length > 0} label="Resources requested" detail={r.allocations.length ? `${r.allocations.length} request(s)` : 'Not yet'} />
          <Step done={r.allocations.some(a => ['Arrived', 'Completed'].includes(a.status))} label="Response" detail={r.status} />
        </ol>
        {r.reviewNote && <p className="muted-line"><b>Coordinator note:</b> {r.reviewNote}</p>}
        {r.allocations.length > 0 && <div className="allocation-box"><h4>Resource requests</h4>{r.allocations.map(a => <div className="alloc-row" key={a.id}><div><b>{a.quantity} × {a.resourceType}</b><small>{a.providerName}{a.etaMinutes ? ` · est. ${a.etaMinutes} min` : ''}</small></div><StatusPill status={a.status} /></div>)}<small className="muted-line">Estimated times are not guarantees. In immediate danger call 112.</small></div>}
        <div className="row-gap"><ConfBadge label={r.confidenceLabel} score={r.confidence} /><StatusPill status={r.status} /><button className="btn ghost" onClick={() => ctx.openIncident(r.id)}>Open details, add photos</button></div></article>)}</div>}
    <SafetyNote /></>;
}
function Step({ done, bad, label, detail }: { done?: boolean; bad?: boolean; label: string; detail: string }) {
  return <li className={bad ? 'bad' : done ? 'done' : ''}>{done ? <CheckCircle2 size={16} /> : <Clock3 size={16} />}<div><b>{label}</b><small>{detail}</small></div></li>;
}
