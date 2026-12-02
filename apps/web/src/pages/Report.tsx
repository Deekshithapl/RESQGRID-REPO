import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, LocateFixed, ShieldCheck, Sparkles, WifiOff } from 'lucide-react';
import { api, errMsg } from '../api';
import { clearDraft, loadDraft, newClientRef, saveDraft, shortRef, submitReport } from '../offline';
import type { Analysis, Ctx } from '../types';
import { DEFAULT_CENTRE, INCIDENT_TYPES, PanelTitle } from '../ui';

const blank = { title: '', description: '', incidentType: 'Flood', urgency: 5, peopleAffected: 1, locationLabel: '', lat: String(DEFAULT_CENTRE.lat), lon: String(DEFAULT_CENTRE.lon) };

export default function Report({ ctx }: { ctx: Ctx }) {
  const draft = useRef(loadDraft(ctx.user.id));
  const [form, setForm] = useState<typeof blank>(draft.current?.form ?? blank);
  const clientRef = useRef<string>(draft.current?.clientRef ?? newClientRef());
  const [busy, setBusy] = useState(false); const [ai, setAi] = useState<Analysis | null>(null); const [aiBusy, setAiBusy] = useState(false);
  const [restored] = useState(Boolean(draft.current));
  const set = (k: keyof typeof blank, v: any) => setForm(p => ({ ...p, [k]: v }));

  useEffect(() => { const t = setTimeout(() => saveDraft(ctx.user.id, form, clientRef.current), 400); return () => clearTimeout(t); }, [form, ctx.user.id]);

  async function analyse() {
    setAiBusy(true);
    try { setAi((await api<{ analysis: Analysis }>('POST', '/incidents/analyze', { description: form.description })).analysis); }
    catch (e) { ctx.fail(errMsg(e)); } finally { setAiBusy(false); }
  }
  function locate() {
    if (!navigator.geolocation) return ctx.fail('Location is not available in this browser.');
    navigator.geolocation.getCurrentPosition(p => { set('lat', p.coords.latitude.toFixed(6)); set('lon', p.coords.longitude.toFixed(6)); ctx.say('Location filled from your device.'); }, () => ctx.fail('Could not read your location. Enter coordinates manually.'), { enableHighAccuracy: true, timeout: 10000 });
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault(); if (busy) return; setBusy(true);
    try {
      const payload = { ...form, urgency: Number(form.urgency), peopleAffected: Number(form.peopleAffected), lat: Number(form.lat), lon: Number(form.lon) };
      const r = await submitReport(ctx.user.id, payload, clientRef.current);
      clearDraft(); clientRef.current = newClientRef(); setForm(blank); setAi(null); ctx.bumpOutbox();
      if (r.kind === 'queued') { ctx.say(`Saved on this device (${shortRef(r.item.clientRef)}). It has NOT reached responders yet and will be sent automatically when you are back online.`); ctx.go('My Reports'); }
      else { ctx.say(r.duplicate ? 'This report had already been received; no duplicate was created.' : `Report submitted. It is unverified until a coordinator reviews it.${r.possibleDuplicateOf ? ' It may duplicate a nearby report; a coordinator will check.' : ''} You can add photos or more detail now.`); await ctx.refresh(); ctx.openIncident(r.incident.id); }
    } catch (x) { ctx.fail(errMsg(x)); } finally { setBusy(false); }
  }
  const atDefault = Number(form.lat) === DEFAULT_CENTRE.lat && Number(form.lon) === DEFAULT_CENTRE.lon;

  return <div className="two-col"><section className="panel"><PanelTitle title="Submit an incident report" subtitle="Provide the clearest details you can. Reports are unverified until reviewed." />
    {!ctx.online && <div className="notice offline"><WifiOff size={16} />You are offline. You can still write and submit; the report is saved on this device and sent automatically when the connection returns.</div>}
    {restored && <div className="notice success">Restored your unfinished draft from this device.</div>}
    <form className="form-grid" onSubmit={submit}>
      <label>Incident title<input required minLength={3} maxLength={160} value={form.title} onChange={e => set('title', e.target.value)} placeholder="e.g. Waterlogging near apartment" /></label>
      <label>Incident type<select value={form.incidentType} onChange={e => set('incidentType', e.target.value)}>{INCIDENT_TYPES.map(x => <option key={x}>{x}</option>)}</select></label>
      <label className="span-two">What happened?<textarea rows={4} maxLength={5000} value={form.description} onChange={e => set('description', e.target.value)} placeholder="Describe what you observed. Do not include sensitive personal information." /></label>
      <div className="span-two ai-row"><button type="button" className="btn ghost" disabled={aiBusy || form.description.trim().length < 10 || !ctx.online} onClick={analyse}><Sparkles size={15} /> {aiBusy ? 'Analysing…' : 'Suggest details from my description'}</button><small>Suggestions only. You confirm everything.</small></div>
      {ai && <div className="span-two ai-card"><div className="ai-head"><b>Suggestions</b><span className="badge muted">{ai.mode === 'GEMINI_ASSISTED' ? 'AI-assisted' : 'Keyword rules'}</span></div>
        {ai.summary && <p><b>Summary:</b> {ai.summary}</p>}
        <div className="ai-actions">
          {ai.category && ai.category !== form.incidentType && <button type="button" className="chip" onClick={() => set('incidentType', ai.category)}>Set type: {ai.category}</button>}
          {ai.peopleAffected != null && ai.peopleAffected !== Number(form.peopleAffected) && <button type="button" className="chip" onClick={() => set('peopleAffected', ai.peopleAffected)}>Set people affected: {ai.peopleAffected}</button>}
          {ai.summary && !form.title && <button type="button" className="chip" onClick={() => set('title', ai.summary.slice(0, 120))}>Use summary as title</button>}
        </div>
        {ai.immediateNeeds.length > 0 && <p><b>Possible immediate needs:</b> {ai.immediateNeeds.join(', ')}</p>}
        {ai.followUpQuestions.length > 0 && <><b>Could you add details on:</b><ul className="plain-list">{ai.followUpQuestions.map((q, k) => <li key={k}>{q}</li>)}</ul></>}
        {ai.urgencyHint && <p className="muted-line">Urgency hint: {ai.urgencyHint}. Set the urgency yourself below.</p>}
        <small className="muted-line">{ai.note}</small></div>}
      <label className="span-two">Location / landmark<input required minLength={2} value={form.locationLabel} onChange={e => set('locationLabel', e.target.value)} placeholder="Street, landmark, neighbourhood" /></label>
      <div className="form-two"><label>Latitude<input type="number" step="any" min="6" max="37" required value={form.lat} onChange={e => set('lat', e.target.value)} /></label><label>Longitude<input type="number" step="any" min="68" max="98" required value={form.lon} onChange={e => set('lon', e.target.value)} /></label></div>
      <div className="span-two ai-row"><button type="button" className="btn ghost" onClick={locate}><LocateFixed size={15} /> Use my current location</button>{atDefault && <small className="warn-text">These are the default map-centre coordinates. Please confirm the exact location.</small>}</div>
      <div className="form-two"><label>Urgency (1–10)<input type="number" min="1" max="10" required value={form.urgency} onChange={e => set('urgency', Number(e.target.value))} /></label><label>People affected<input type="number" min="0" max="100000" required value={form.peopleAffected} onChange={e => set('peopleAffected', Number(e.target.value))} /></label></div>
      <div className="form-notice span-two"><AlertTriangle size={17} /><span>This does not alert emergency services. In immediate danger, call 112.</span></div>
      <button className="btn primary span-two" type="submit" disabled={busy}>{busy ? 'Submitting…' : ctx.online ? 'Submit report' : 'Save report on this device'} <ChevronRight size={16} /></button>
    </form></section>
    <aside className="panel guidance"><div className="guidance-icon"><ShieldCheck size={22} /></div><h3>Help responders understand</h3><ul><li>Use a specific landmark or street name.</li><li>Estimate urgency by immediate risk to life.</li><li>Describe what you observed, not assumptions.</li><li>Add a photo after submitting; it raises confidence.</li><li>Never enter passwords or sensitive personal details.</li></ul>
      <div className="mini-warning"><AlertTriangle size={16} /><span>Offline reports show as “Waiting to synchronize”. Responders do not see them until they send.</span></div></aside></div>;
}
