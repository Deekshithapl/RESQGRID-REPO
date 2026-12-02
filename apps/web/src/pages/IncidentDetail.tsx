import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Camera, CheckCircle2, MapPin, MessageSquarePlus, ThumbsUp, XCircle } from 'lucide-react';
import { api, ApiError, errMsg, fetchImageUrl, uploadImage } from '../api';
import AssessmentPanel from '../AssessmentPanel';
import type { Ctx, Incident } from '../types';
import { PanelTitle, StatusPill, fmt, timeAgo } from '../ui';
import CoordinatorPanel from './CoordinatorPanel';

type Detail = { incident: Incident; observations: any[]; history: any[]; evidence: { id: string; mime: string; size: number; createdAt: string; mine: boolean }[]; assessments?: any[]; plan?: any; possibleDuplicate?: any };
const KIND_LABEL: Record<string, string> = { confirm: 'Confirmed the incident', independent_observation: 'Independent observation', wrong_location: 'Says the location is wrong', update: 'Update' };

/** Reduce a photo to ~1600px JPEG so it uploads quickly on poor connections and stays under the size limit. */
async function shrink(file: File): Promise<File> {
  if (!file.type.startsWith('image/') || file.size < 400_000) return file;
  try {
    const bmp = await createImageBitmap(file); const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    const blob: Blob | null = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
    return blob ? new File([blob], 'photo.jpg', { type: 'image/jpeg' }) : file;
  } catch { return file; }
}
function Photo({ id }: { id: string }) {
  const [url, setUrl] = useState<string | null>(null); const [bad, setBad] = useState(false);
  useEffect(() => { let u: string | null = null; fetchImageUrl(`/evidence/${id}`).then(x => { u = x; setUrl(x); }).catch(() => setBad(true)); return () => { if (u) URL.revokeObjectURL(u); }; }, [id]);
  return bad ? <div className="photo ph">Unavailable</div> : url ? <a href={url} target="_blank" rel="noreferrer"><img className="photo" src={url} alt="Evidence" /></a> : <div className="photo ph">Loading…</div>;
}

export default function IncidentDetail({ ctx, id, back }: { ctx: Ctx; id: string; back: () => void }) {
  const [d, setD] = useState<Detail | null>(null); const [err, setErr] = useState('');
  const [kind, setKind] = useState<string | null>(null); const [note, setNote] = useState(''); const [withLoc, setWithLoc] = useState(true); const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = useCallback(async () => { try { setD(await api<Detail>('GET', `/incidents/${id}`)); setErr(''); } catch (e) { setErr(e instanceof ApiError && e.status === 404 ? 'This incident is no longer available.' : errMsg(e)); } }, [id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === 'visible' && ctx.online) void load(); }, 20000); return () => clearInterval(t); }, [load, ctx.online]);

  if (err) return <><button className="text-button" onClick={back}><ArrowLeft size={15} /> Back</button><div className="notice error">{err}</div></>;
  if (!d) return <p className="muted-line">Loading incident…</p>;
  const i = d.incident, isCoord = ctx.user.role === 'coordinator', open = !['Resolved', 'Closed', 'Rejected'].includes(i.status);

  async function submitObs(e: React.FormEvent) {
    e.preventDefault(); if (!kind) return; setBusy(true);
    try {
      let coords: { lat?: number; lon?: number } = {};
      if (withLoc && kind !== 'update' && navigator.geolocation) coords = await new Promise(res => navigator.geolocation.getCurrentPosition(p => res({ lat: p.coords.latitude, lon: p.coords.longitude }), () => res({}), { timeout: 6000 }));
      await api('POST', `/incidents/${id}/observations`, { kind, note, ...coords });
      ctx.say(coords.lat !== undefined ? 'Thank you. Your located observation was sent to the coordinators.' : 'Thank you. Your observation was sent (without a location it counts for less).');
      setKind(null); setNote(''); await load(); await ctx.refresh();
    } catch (x) { ctx.fail(errMsg(x)); } finally { setBusy(false); }
  }
  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []); e.target.value = ''; if (!files.length) return; setBusy(true);
    try { for (const f of files.slice(0, 3)) await uploadImage(`/incidents/${id}/evidence`, await shrink(f)); ctx.say('Photo attached. Confidence was recalculated.'); await load(); await ctx.refresh(); }
    catch (x) { ctx.fail(errMsg(x)); } finally { setBusy(false); }
  }

  return <>
    <button className="text-button" onClick={back}><ArrowLeft size={15} /> Back</button>
    <section className="panel inc-head"><div className="summary-head"><div><span className="eyebrow">{i.incidentType.toUpperCase()}</span><h2>{i.title}</h2><p><MapPin size={13} /> {i.locationLabel} · reported {timeAgo(i.reportedAt)}</p></div><StatusPill status={i.status} /></div>
      <div className="summary-metrics"><div><small>Reported urgency</small><b>{i.urgency}/10</b></div><div><small>People affected</small><b>{i.peopleAffected}{i.peopleVerified ? ' ✓' : ''}</b></div><div><small>Community confirmations</small><b>{i.confirmations}</b></div><div><small>Photos</small><b>{i.evidenceCount}</b></div></div>
      {i.description && <p className="incident-description">{i.description}</p>}
      {i.reviewNote && (isCoord || i.mine) && <p className="muted-line"><b>Coordinator note:</b> {i.reviewNote}</p>}
      <a className="map-link" href={`https://www.openstreetmap.org/?mlat=${i.lat}&mlon=${i.lon}#map=16/${i.lat}/${i.lon}`} target="_blank" rel="noreferrer"><MapPin size={14} /> Open location ↗</a></section>

    <AssessmentPanel incident={i} coordinator={isCoord} />
    {(isCoord || i.mine) && i.aiSummary && <section className="panel"><PanelTitle title="Automatic understanding of the report" subtitle={i.aiSummary.mode === 'GEMINI_ASSISTED' ? 'AI-assisted suggestions. Unconfirmed.' : 'Keyword-based suggestions. Unconfirmed.'} />
      {i.aiSummary.summary && <p>{i.aiSummary.summary}</p>}{i.aiSummary.immediateNeeds?.length > 0 && <p><b>Possible needs:</b> {i.aiSummary.immediateNeeds.join(', ')}</p>}{i.aiSummary.followUpQuestions?.length > 0 && <><b>Follow-up questions</b><ul className="plain-list">{i.aiSummary.followUpQuestions.map((q, k) => <li key={k}>{q}</li>)}</ul></>}</section>}

    <section className="panel"><PanelTitle title="Community verification" subtitle="Nearby people can confirm, correct or add to this report. A coordinator makes the final decision." />
      {open && ctx.online && <>{kind === null ? <div className="row-gap wrap">
        {!i.mine && <><button className="btn ghost" onClick={() => setKind('confirm')}><ThumbsUp size={14} /> I can confirm this</button><button className="btn ghost" onClick={() => setKind('independent_observation')}><CheckCircle2 size={14} /> Add my own observation</button><button className="btn ghost" onClick={() => setKind('wrong_location')}><XCircle size={14} /> Location is wrong</button></>}
        <button className="btn ghost" onClick={() => setKind('update')}><MessageSquarePlus size={14} /> Add an update</button></div>
        : <form className="obs-form" onSubmit={submitObs}><b>{KIND_LABEL[kind]}</b><textarea rows={2} maxLength={1000} required={kind === 'update' || kind === 'independent_observation'} value={note} onChange={e => setNote(e.target.value)} placeholder={kind === 'wrong_location' ? 'Where is it actually? (optional)' : 'What did you see?'} />
          {kind !== 'update' && <label className="check"><input type="checkbox" checked={withLoc} onChange={e => setWithLoc(e.target.checked)} /> Attach my current location (observations near the incident count for more)</label>}
          <div className="row-gap"><button className="btn primary" disabled={busy}>Send</button><button type="button" className="btn ghost" onClick={() => setKind(null)}>Cancel</button></div></form>}</>}
      {!ctx.online && <p className="muted-line">Observations need an internet connection.</p>}
      {d.observations.length ? <ul className="history-list">{d.observations.map(o => <li key={o.id}><b>{o.mine ? 'You' : o.author}</b>: {KIND_LABEL[o.kind]}{o.distanceKm != null && <> · {o.distanceKm} km from the incident</>}{o.note && <> “{o.note}”</>}<small>{fmt(o.createdAt)}</small></li>)}</ul> : <p className="muted-line">No community observations yet.</p>}</section>

    <section className="panel"><PanelTitle title="Photo evidence" subtitle="Photos raise confidence and help coordinators verify. Avoid faces and personal details." />
      {open && ctx.online && <><input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={upload} /><button className="btn ghost" disabled={busy} onClick={() => fileRef.current?.click()}><Camera size={15} /> Add photo</button></>}
      <div className="photo-grid">{d.evidence.map(e => <Photo key={e.id} id={e.id} />)}</div>{!d.evidence.length && <p className="muted-line">{i.evidenceCount ? `${i.evidenceCount} photo(s) attached; visible to the reporter and coordinators.` : 'No photos attached.'}</p>}</section>

    <section className="panel"><PanelTitle title="Verification history" subtitle="Every status change is recorded." />
      <ul className="history-list">{d.history.map(h => <li key={h.id}><b>{h.event.replace(/_/g, ' ')}</b>{h.toStatus && <> → {h.toStatus}</>} <small>{h.actorRole} · {fmt(h.createdAt)}</small>{h.note && <small>“{h.note}”</small>}</li>)}</ul></section>

    {isCoord && d.plan && d.assessments && <CoordinatorPanel ctx={ctx} d={d as any} reload={load} />}
  </>;
}
