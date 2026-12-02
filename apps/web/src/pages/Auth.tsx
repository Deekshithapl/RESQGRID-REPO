import React, { useState } from 'react';
import { Activity, ChevronRight, KeyRound, MapPin, ShieldCheck, Siren, Truck, Users } from 'lucide-react';
import { api, errMsg } from '../api';
import type { Role, User } from '../types';
import { DEFAULT_CENTRE, PROVIDER_TYPES, RESOURCE_TYPES } from '../ui';

export default function Auth({ onAuthed, initialError }: { onAuthed: (user: User, token: string) => void; initialError?: string }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [role, setRole] = useState<Role>('public');
  const [f, setF] = useState({ name: '', email: '', password: '', invite: '', org: '', ptype: 'Hospital', lat: String(DEFAULT_CENTRE.lat), lon: String(DEFAULT_CENTRE.lon), rtype: 'Ambulance', total: 5, avail: 2, phone: '' });
  const [err, setErr] = useState(initialError || ''); const [busy, setBusy] = useState(false);
  const set = (k: string, v: any) => setF(p => ({ ...p, [k]: v }));

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr('');
    if (mode === 'register') {
      if (f.password.length < 8 || !/[A-Za-z]/.test(f.password) || !/\d/.test(f.password)) return setErr('Password must be at least 8 characters and include a letter and a number.');
      if (role === 'provider' && f.avail > f.total) return setErr('Available quantity cannot exceed total quantity.');
    }
    setBusy(true);
    try {
      const body = mode === 'login' ? { email: f.email, password: f.password } : {
        name: f.name, email: f.email, password: f.password, role,
        ...(role === 'coordinator' ? { inviteCode: f.invite } : {}),
        ...(role === 'provider' ? { provider: { name: f.org || f.name, providerType: f.ptype, lat: Number(f.lat), lon: Number(f.lon), contactPhone: f.phone || undefined, resources: [{ resourceType: f.rtype, quantityTotal: Number(f.total), quantityAvailable: Number(f.avail) }] } } : {})
      };
      const r = await api<{ token: string; user: User }>('POST', mode === 'login' ? '/auth/login' : '/auth/register', body);
      onAuthed(r.user, r.token);
    } catch (x: any) {
      const issues = x?.data?.issues?.fieldErrors; const first = issues && Object.values(issues).flat()[0];
      setErr(first ? String(first) : errMsg(x));
    } finally { setBusy(false); }
  }

  return <div className="auth-shell"><div className="auth-left"><div className="brand"><span className="brand-mark"><Activity size={25} /></span><span>RESQ<span className="brand-accent">GRID</span><small>COMMUNITY RESPONSE NETWORK</small></span></div>
    <div className="auth-hero"><div className="eyebrow"><span className="live-dot" /> RESILIENCE THROUGH COORDINATION</div><h1>When every minute matters,<br /><em>coordination saves lives.</em></h1><p>One shared view for incident reporting, community verification, resource availability and coordinator-approved response.</p>
      <div className="auth-stats"><div><Siren /><b>Report</b><small>Works even when the connection drops</small></div><div><MapPin /><b>Verify</b><small>Community and coordinator review</small></div><div><Users /><b>Coordinate</b><small>Reserved, non-duplicated resources</small></div></div></div>
    <div className="auth-foot"><ShieldCheck size={15} /> Prototype platform · Not an official emergency service</div></div>
    <div className="auth-right"><form className="login-card" onSubmit={submit}>
      <div className="login-top"><span className="login-symbol"><ShieldCheck size={22} /></span><div><div className="eyebrow">WELCOME TO RESQGRID</div><h2>{mode === 'login' ? 'Sign in' : 'Create your account'}</h2><p>{mode === 'login' ? 'Use the e-mail and password you registered with.' : 'Choose the account type that matches your role.'}</p></div></div>
      {mode === 'register' && <div className="role-switch three">{([['public', 'Public', <Users size={16} key="u" />], ['provider', 'Provider', <Truck size={16} key="t" />], ['coordinator', 'Coordinator', <KeyRound size={16} key="k" />]] as const).map(([r, l, ic]) =>
        <button type="button" key={r} className={role === r ? 'selected' : ''} onClick={() => { setRole(r); setErr(''); }}>{ic} {l}</button>)}</div>}
      {mode === 'register' && <label>Your name<input required minLength={2} value={f.name} onChange={e => set('name', e.target.value)} autoComplete="name" /></label>}
      <label>Email address<input type="email" required value={f.email} onChange={e => set('email', e.target.value)} autoComplete="email" placeholder="you@example.com" /></label>
      <label>Password{mode === 'register' && <span>(8+ characters, letters and numbers)</span>}<input type="password" required minLength={mode === 'register' ? 8 : 1} value={f.password} onChange={e => set('password', e.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} /></label>
      {mode === 'register' && role === 'coordinator' && <label>Coordinator invite code<input required type="password" value={f.invite} onChange={e => set('invite', e.target.value)} placeholder="Given to you by an administrator" /></label>}
      {mode === 'register' && role === 'provider' && <>
        <label>Organisation / provider name<input required minLength={2} value={f.org} onChange={e => set('org', e.target.value)} placeholder="e.g. City Care Hospital" /></label>
        <div className="form-two"><label>Provider type<select value={f.ptype} onChange={e => set('ptype', e.target.value)}>{PROVIDER_TYPES.map(x => <option key={x}>{x}</option>)}</select></label><label>Contact phone <span>(optional)</span><input value={f.phone} onChange={e => set('phone', e.target.value)} /></label></div>
        <div className="form-two"><label>Latitude<input required type="number" step="any" min="6" max="37" value={f.lat} onChange={e => set('lat', e.target.value)} /></label><label>Longitude<input required type="number" step="any" min="68" max="98" value={f.lon} onChange={e => set('lon', e.target.value)} /></label></div>
        <label>First resource category<select value={f.rtype} onChange={e => set('rtype', e.target.value)}>{RESOURCE_TYPES.map(x => <option key={x}>{x}</option>)}</select></label>
        <div className="form-two"><label>Total units<input type="number" min={0} required value={f.total} onChange={e => set('total', Number(e.target.value))} /></label><label>Available now<input type="number" min={0} max={f.total} required value={f.avail} onChange={e => set('avail', Number(e.target.value))} /></label></div>
        <div className="demo-note"><ShieldCheck size={15} /><span>Your listing stays <b>unverified</b> until a coordinator reviews it. Quantities are self-reported.</span></div></>}
      {err && <div className="notice error">{err}</div>}
      <button className="btn primary wide" type="submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'} <ChevronRight size={17} /></button>
      <p className="login-disclaimer">{mode === 'login' ? <>No account? <a href="#register" onClick={ev => { ev.preventDefault(); setMode('register'); setErr(''); }}><b>Register</b></a></> : <>Already registered? <a href="#login" onClick={ev => { ev.preventDefault(); setMode('login'); setErr(''); }}><b>Sign in</b></a></>}<br />For real emergencies in India, call <b>112</b>. RESQGRID does not dispatch emergency services.</p>
    </form></div></div>;
}
