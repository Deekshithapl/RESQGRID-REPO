import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, Bell, CheckCircle2, Download, Eye, LogOut, MapPin, Megaphone, Package, Plus, RefreshCw, ShieldCheck, Siren, Truck, WifiOff, X, ClipboardList, Waves } from 'lucide-react';
import { NetworkError, api, errMsg, getToken, setToken, setUnauthorizedHandler } from './api';
import { loadOutbox, syncOutbox } from './offline';
import type { Ctx, Incident, Notification, Overview as OverviewT, Provider, User } from './types';
import Auth from './pages/Auth';
import { Allocations, ProvidersAdmin, ReviewQueue } from './pages/Coordinator';
import { Alerts, Notifications } from './pages/Alerts';
import IncidentDetail from './pages/IncidentDetail';
import MapPage from './pages/MapPage';
import MyReports from './pages/MyReports';
import Overview from './pages/Overview';
import { Directory, MyResources, Requests } from './pages/Provider';
import Report from './pages/Report';
import { isOpen } from './ui';

const NAV: Record<string, string[]> = {
  public: ['Overview', 'Report Emergency', 'My Reports', 'Emergency Map', 'Nearby Resources', 'Safety Alerts', 'Notifications'],
  provider: ['Overview', 'Resource Requests', 'My Resources', 'Incident Feed', 'Emergency Map', 'Safety Alerts', 'Notifications'],
  coordinator: ['Overview', 'Review Queue', 'Allocations', 'Providers', 'Emergency Map', 'Safety Alerts', 'Notifications']
};
const ICON: Record<string, JSX.Element> = { Overview: <Activity size={17} />, 'Report Emergency': <Siren size={17} />, 'My Reports': <ClipboardList size={17} />, 'Emergency Map': <MapPin size={17} />, 'Nearby Resources': <Package size={17} />, 'My Resources': <Package size={17} />, 'Safety Alerts': <Megaphone size={17} />, 'Resource Requests': <Truck size={17} />, 'Incident Feed': <Waves size={17} />, 'Review Queue': <Eye size={17} />, Allocations: <Truck size={17} />, Providers: <ShieldCheck size={17} />, Notifications: <Bell size={17} /> };
const CACHE = 'rq_cache_v2';
const readCache = () => { try { return JSON.parse(localStorage.getItem(CACHE) || 'null') as { incidents: Incident[]; providers: Provider[]; overview: OverviewT; at: string } | null; } catch { return null; } };
const USER_KEY = 'rq_user';

export default function App() {
  const [user, setUser] = useState<User | null>(null); const [booting, setBooting] = useState(Boolean(getToken())); const [authError, setAuthError] = useState('');
  const [page, setPage] = useState('Overview'); const [detailId, setDetailId] = useState<string | null>(null);
  const [incidents, setIncidents] = useState<Incident[]>([]); const [providers, setProviders] = useState<Provider[]>([]); const [overview, setOverview] = useState<OverviewT>({});
  const [notifs, setNotifs] = useState<{ items: Notification[]; unread: number }>({ items: [], unread: 0 });
  const [notice, setNotice] = useState(''); const [error, setError] = useState(''); const [stale, setStale] = useState<string | null>(null);
  const [navOnline, setNavOnline] = useState(navigator.onLine); const [apiDown, setApiDown] = useState(false); const [outboxCount, setOutboxCount] = useState(0);
  const [installEvt, setInstallEvt] = useState<any>(null);
  const userRef = useRef<User | null>(null); userRef.current = user;
  const online = navOnline && !apiDown;

  const logout = useCallback((msg = '') => { setToken(null); try { localStorage.removeItem(USER_KEY); } catch { /* ignore */ } setUser(null); setPage('Overview'); setDetailId(null); setAuthError(msg); setNotice(''); setError(''); }, []);
  useEffect(() => { setUnauthorizedHandler(() => logout('Your session has expired. Please sign in again.')); return () => setUnauthorizedHandler(null); }, [logout]);

  // restore session (works offline from the cached profile)
  useEffect(() => { (async () => {
    if (!getToken()) return setBooting(false);
    try { setUser((await api<{ user: User }>('GET', '/auth/me')).user); }
    catch (e) { if (e instanceof NetworkError) { try { const u = JSON.parse(localStorage.getItem(USER_KEY) || 'null'); if (u) { setUser(u); setApiDown(true); } else logout(); } catch { logout(); } } else logout(); }
    finally { setBooting(false); }
  })(); }, [logout]);

  const refresh = useCallback(async () => {
    const u = userRef.current; if (!u) return;
    try {
      const [i, p, o] = await Promise.all([api<{ items: Incident[] }>('GET', `/incidents?scope=${u.role === 'coordinator' ? 'all' : 'open'}`), api<{ items: Provider[] }>('GET', '/providers'), api<OverviewT>('GET', '/overview')]);
      setIncidents(i.items); setProviders(p.items); setOverview(o); setStale(null); setApiDown(false);
      try { localStorage.setItem(CACHE, JSON.stringify({ incidents: i.items, providers: p.items, overview: o, at: new Date().toISOString() })); } catch { /* quota */ }
    } catch (e) {
      if (e instanceof NetworkError) { setApiDown(true); const c = readCache(); if (c) { setIncidents(c.incidents); setProviders(c.providers); setOverview(c.overview); setStale(c.at); } }
      else setError(errMsg(e));
    }
  }, []);
  const loadNotifs = useCallback(async () => { if (!userRef.current) return; try { const r = await api<{ items: Notification[]; unread: number }>('GET', '/notifications'); setNotifs(r); } catch { /* offline */ } }, []);
  const syncNow = useCallback(async () => {
    const u = userRef.current; if (!u) return;
    const r = await syncOutbox(u.id, () => setOutboxCount(loadOutbox(u.id).length));
    setOutboxCount(loadOutbox(u.id).length);
    if (r.sent) { setNotice(`${r.sent} offline report(s) were submitted. They are unverified until a coordinator reviews them.`); await refresh(); await loadNotifs(); }
    if (r.failed) setError(`${r.failed} queued report(s) were rejected by the server. Open My Reports to fix or discard them.`);
  }, [refresh, loadNotifs]);

  useEffect(() => { if (!user) return; setOutboxCount(loadOutbox(user.id).length); void refresh(); void loadNotifs(); if (navigator.onLine) void syncNow();
    const t = setInterval(() => { if (document.visibilityState === 'visible') { void refresh(); void loadNotifs(); if (loadOutbox(user.id).length) void syncNow(); } }, 25000); return () => clearInterval(t); }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const on = () => { setNavOnline(true); void refresh(); void syncNow(); }, off = () => setNavOnline(false), pre = (e: Event) => { e.preventDefault(); setInstallEvt(e); };
    window.addEventListener('online', on); window.addEventListener('offline', off); window.addEventListener('beforeinstallprompt', pre);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); window.removeEventListener('beforeinstallprompt', pre); };
  }, [refresh, syncNow]);

  async function markRead(ids: string[]) { setNotifs(n => ({ items: n.items.map(x => ids.includes(x.id) ? { ...x, readAt: x.readAt || new Date().toISOString() } : x), unread: Math.max(0, n.unread - ids.filter(id => n.items.find(x => x.id === id && !x.readAt)).length) })); try { await api('POST', '/notifications/read', { ids }); } catch { /* offline */ } }
  async function markAll() { setNotifs(n => ({ items: n.items.map(x => ({ ...x, readAt: x.readAt || new Date().toISOString() })), unread: 0 })); try { await api('POST', '/notifications/read', { all: true }); } catch { /* offline */ } }

  const ctx: Ctx | null = useMemo(() => user ? {
    user, incidents, providers, overview, online, stale, refresh, say: m => { setNotice(m); setError(''); }, fail: m => { setError(m); }, go: p => { setPage(p); setDetailId(null); setError(''); },
    openIncident: id => { setDetailId(id); setError(''); window.scrollTo?.(0, 0); }, outboxCount, syncNow, bumpOutbox: () => setOutboxCount(loadOutbox(user.id).length)
  } : null, [user, incidents, providers, overview, online, stale, refresh, outboxCount, syncNow]);

  if (booting) return <div className="boot">Loading RESQGRID…</div>;
  if (!user || !ctx) return <Auth initialError={authError} onAuthed={(u, t) => { setToken(t); try { localStorage.setItem(USER_KEY, JSON.stringify(u)); } catch { /* ignore */ } setAuthError(''); setUser(u); setPage('Overview'); }} />;

  const o = overview as Record<string, any>; const nav = NAV[user.role];
  const badge = (item: string) => item === 'Notifications' && notifs.unread ? notifs.unread : item === 'Review Queue' && o.awaitingReview ? o.awaitingReview : item === 'Resource Requests' && o.pendingRequests ? o.pendingRequests : item === 'My Reports' && outboxCount ? outboxCount : 0;
  const roleLabel = user.role === 'public' ? 'Public account' : user.role === 'provider' ? 'Service provider' : 'Coordinator';
  const title = detailId ? 'Incident details' : page;

  let body: JSX.Element;
  if (detailId) body = <IncidentDetail key={detailId} ctx={ctx} id={detailId} back={() => setDetailId(null)} />;
  else switch (page) {
    case 'Report Emergency': body = <Report ctx={ctx} />; break;
    case 'My Reports': body = <MyReports ctx={ctx} />; break;
    case 'Emergency Map': body = <MapPage ctx={ctx} />; break;
    case 'Nearby Resources': body = <Directory ctx={ctx} />; break;
    case 'Safety Alerts': body = <Alerts ctx={ctx} />; break;
    case 'Notifications': body = <Notifications ctx={ctx} items={notifs.items} unread={notifs.unread} markRead={markRead} markAll={markAll} reload={loadNotifs} />; break;
    case 'My Resources': body = <MyResources ctx={ctx} />; break;
    case 'Resource Requests': body = <Requests ctx={ctx} />; break;
    case 'Review Queue': body = <ReviewQueue ctx={ctx} />; break;
    case 'Allocations': body = <Allocations ctx={ctx} />; break;
    case 'Providers': body = <ProvidersAdmin ctx={ctx} />; break;
    case 'Incident Feed': body = <><div className="section-heading"><div><h2>Community incident feed</h2><p>Awareness only. It is not a dispatch instruction.</p></div><span className="soft-pill">{incidents.filter(isOpen).length} open</span></div><Alerts ctx={ctx} /></>; break;
    default: body = <Overview ctx={ctx} />;
  }

  return <div className="app-shell"><aside className="sidebar"><div className="brand"><span className="brand-mark"><Activity size={22} /></span><span>RESQ<span className="brand-accent">GRID</span><small>RESPONSE NETWORK</small></span></div>
    <div className="workspace-label">WORKSPACE</div><div className="profile-chip"><div className="profile-avatar">{user.name.slice(0, 1).toUpperCase()}</div><div><b>{user.name}</b><small>{roleLabel}</small></div><span className="online-dot" /></div>
    <div className="nav-label">MENU</div>
    {nav.map(item => { const n = badge(item); return <button key={item} className={`nav-item ${!detailId && page === item ? 'active' : ''}`} onClick={() => ctx.go(item)}>{ICON[item]}<span>{item}</span>{n > 0 && <b className="nav-count">{n}</b>}</button>; })}
    <div className="sidebar-bottom"><div className="api-state"><span className={`state-dot ${online ? '' : 'amber'}`} /><div><b>{online ? 'Connected' : 'Offline mode'}</b><small>{online ? 'Live data' : stale ? `Last data ${new Date(stale).toLocaleTimeString()}` : 'No cached data'}</small></div></div>
      <button className="nav-item logout" onClick={() => logout()}><LogOut size={17} /><span>Sign out</span></button><p className="sidebar-disclaimer">Prototype only. Verify information before acting.</p></div></aside>
    <main className="main-area"><header className="topbar"><div><div className="eyebrow">{user.role === 'public' ? 'COMMUNITY PORTAL' : user.role === 'provider' ? 'RESOURCE PARTNER PORTAL' : 'COORDINATION DESK'}</div><h1>{title}</h1></div>
      <div className="top-actions">{installEvt && <button className="btn ghost small" onClick={async () => { installEvt.prompt(); await installEvt.userChoice; setInstallEvt(null); }}><Download size={14} /> Install app</button>}
        <button className="icon-button bell" onClick={() => ctx.go('Notifications')} title="Notifications"><Bell size={17} />{notifs.unread > 0 && <b>{notifs.unread > 9 ? '9+' : notifs.unread}</b>}</button>
        <button className="icon-button" onClick={() => { void refresh(); void loadNotifs(); }} title="Refresh data"><RefreshCw size={17} /></button><button className="avatar-small" title={user.email}>{user.name.slice(0, 1).toUpperCase()}</button></div></header>
      <div className="content-area">
        {!online && <div className="notice offline"><WifiOff size={16} /><span><b>You are offline.</b> {stale ? `Showing data from ${new Date(stale).toLocaleString()}. ` : ''}{user.role === 'public' ? 'You can still write reports; they are saved on this device and sent when you reconnect.' : 'Changes need a connection.'}</span></div>}
        {outboxCount > 0 && <div className="notice warn"><AlertTriangle size={16} /><span><b>{outboxCount} report(s) waiting to synchronize.</b> {online ? 'Sending…' : 'Responders have not received them yet.'}</span>{online && <button className="btn small ghost" onClick={() => void syncNow()}>Send now</button>}<button onClick={() => ctx.go('My Reports')}>View</button></div>}
        {notice && <div className="notice success"><CheckCircle2 size={16} />{notice}<button onClick={() => setNotice('')}><X size={15} /></button></div>}
        {error && <div className="notice error"><AlertTriangle size={16} />{error}<button onClick={() => setError('')}><X size={15} /></button></div>}
        {body}</div>
      <footer className="app-footer"><span><ShieldCheck size={14} /> RESQGRID · Community response prototype</span><span>Not an official emergency service · India emergency number: 112</span></footer></main></div>;
}
