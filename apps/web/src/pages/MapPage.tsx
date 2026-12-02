import { useEffect, useMemo, useState } from 'react';
import { Circle, CircleMarker, MapContainer, Popup, TileLayer, useMap } from 'react-leaflet';
import type { LatLngExpression } from 'leaflet';
import { api, errMsg } from '../api';
import { haversine } from '../geo';
import type { Ctx } from '../types';
import { SafetyNote, isOpen, levelOf } from '../ui';

const PRIO_COLOUR: Record<string, string> = { Critical: '#d94e59', High: '#e8833a', Moderate: '#dca33e', Low: '#5b8bd6' };
const FAC_COLOUR: Record<string, string> = { hospital: '#7a4fd1', clinic: '#9a78e0', shelter: '#1f8f6f', fire_station: '#c2410c', police: '#2f5aa8' };
type Facility = { id: string; name: string; type: string; lat: number; lon: number; address: string | null };

function Loader({ trigger, onCenter }: { trigger: number; onCenter: (lat: number, lon: number) => void }) {
  const map = useMap();
  useEffect(() => { if (trigger > 0) { const c = map.getCenter(); onCenter(c.lat, c.lng); } }, [trigger]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

export default function MapPage({ ctx }: { ctx: Ctx }) {
  const [layers, setLayers] = useState({ incidents: true, providers: true, heat: true, clusters: false, facilities: true });
  const [clusters, setClusters] = useState<any[]>([]); const [facilities, setFacilities] = useState<Facility[]>([]); const [fNote, setFNote] = useState(''); const [trigger, setTrigger] = useState(0); const [loadingF, setLoadingF] = useState(false);
  const open = ctx.incidents.filter(isOpen).filter(i => Number.isFinite(i.lat) && Number.isFinite(i.lon));
  const isCoord = ctx.user.role === 'coordinator';
  useEffect(() => { if (isCoord && ctx.online) api<{ items: any[] }>('GET', '/clusters').then(r => setClusters(r.items)).catch(() => undefined); }, [isCoord, ctx.online, ctx.incidents]);

  // Reported-incident density: how many open reports lie within 1.5 km of each report.
  const heat = useMemo(() => open.map(i => ({ i, n: open.filter(o => haversine(i.lat, i.lon, o.lat, o.lon) <= 1.5).length })), [open]);
  const heatColour = (n: number) => n >= 5 ? '#d94e59' : n >= 3 ? '#f08a2c' : '#3aa57a';

  async function loadFacilities(lat: number, lon: number) {
    setLoadingF(true);
    try { const r = await api<{ facilities: Facility[]; note: string }>('GET', `/live/facilities?lat=${lat}&lon=${lon}&radius=5000`); setFacilities(r.facilities); setFNote(r.note); ctx.say(`${r.facilities.length} mapped facilities loaded around the map centre.`); }
    catch (e) { ctx.fail(errMsg(e)); } finally { setLoadingF(false); }
  }
  const tog = (k: keyof typeof layers) => <label className="check"><input type="checkbox" checked={layers[k]} onChange={e => setLayers({ ...layers, [k]: e.target.checked })} /> {({ incidents: 'Incidents', providers: 'Providers', heat: 'Density heatmap', clusters: 'Possible clusters', facilities: 'Mapped facilities' } as any)[k]}</label>;

  return <><div className="map-heading"><div><h2>Emergency intelligence map</h2><p>Incidents by priority, report density, provider locations and mapped facilities.</p></div>
    <div className="layer-toggles">{tog('incidents')}{tog('providers')}{tog('heat')}{isCoord && tog('clusters')}{tog('facilities')}<button className="btn ghost" disabled={loadingF || !ctx.online} onClick={() => setTrigger(t => t + 1)}>{loadingF ? 'Loading…' : 'Load facilities near map centre'}</button></div></div>
    <div className="map-frame"><MapContainer center={[12.9716, 77.5946] as LatLngExpression} zoom={12} scrollWheelZoom className="resq-leaflet-map tall">
      <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
      <Loader trigger={trigger} onCenter={loadFacilities} />
      {layers.heat && heat.map(({ i, n }) => <Circle key={`h-${i.id}`} center={[i.lat, i.lon]} radius={700} pathOptions={{ color: heatColour(n), fillColor: heatColour(n), fillOpacity: .22, weight: 0 }} />)}
      {layers.clusters && clusters.map(c => <Circle key={c.key} center={[c.lat, c.lon]} radius={Math.max(300, c.radiusKm * 1000 + 200)} pathOptions={{ color: '#6d4bc2', dashArray: '6 6', fillOpacity: .05, weight: 2 }}><Popup><div className="map-popup"><b>Possible cluster: {c.count} × {c.type}</b><br />{c.distinctReporters} distinct reporter(s)<br /><small>For coordinator review; not a confirmed single incident.</small></div></Popup></Circle>)}
      {layers.incidents && open.map(i => { const lv = levelOf(i) || 'Low'; return <CircleMarker key={`i-${i.id}`} center={[i.lat, i.lon]} radius={lv === 'Critical' ? 11 : lv === 'High' ? 9 : 7} pathOptions={{ color: PRIO_COLOUR[lv], fillColor: PRIO_COLOUR[lv], fillOpacity: .9, weight: 2, dashArray: i.verificationStatus === 'Verified' ? undefined : '3 3' }}><Popup><div className="map-popup"><b>{i.title}</b><br />{i.incidentType} · {lv} priority<br /><span>{i.locationLabel}</span><br /><small>{i.verificationStatus}{i.confidenceLabel ? ` · confidence ${i.confidenceLabel}` : ''}</small><br /><button className="btn primary small" onClick={() => ctx.openIncident(i.id)}>Open details</button></div></Popup></CircleMarker>; })}
      {layers.providers && ctx.providers.map(p => <CircleMarker key={`p-${p.id}`} center={[p.lat, p.lon]} radius={8} pathOptions={{ color: '#14795f', fillColor: '#20b58c', fillOpacity: .95, weight: 2 }}><Popup><div className="map-popup"><b>{p.name}</b><br />{p.providerType} · {p.verified ? 'Verified' : 'Unverified'}<br />{p.resources.map(r => <div key={r.id}><small>{r.resourceType}: {r.quantityAvailable} free / {r.quantityTotal}</small></div>)}</div></Popup></CircleMarker>)}
      {layers.facilities && facilities.map(f => <CircleMarker key={f.id} center={[f.lat, f.lon]} radius={5} pathOptions={{ color: FAC_COLOUR[f.type] || '#555', fillColor: FAC_COLOUR[f.type] || '#555', fillOpacity: .85, weight: 1 }}><Popup><div className="map-popup"><b>{f.name}</b><br />{f.type.replace('_', ' ')}{f.address && <><br /><span>{f.address}</span></>}<br /><small>Mapped location only: not confirmed open or with capacity.</small></div></Popup></CircleMarker>)}
    </MapContainer>
      <div className="map-disclaimer"><span className="legend-item"><i className="legend-dot" style={{ background: PRIO_COLOUR.Critical }} />Critical</span><span className="legend-item"><i className="legend-dot" style={{ background: PRIO_COLOUR.High }} />High</span><span className="legend-item"><i className="legend-dot" style={{ background: PRIO_COLOUR.Moderate }} />Moderate</span><span className="legend-item"><i className="legend-dot" style={{ background: PRIO_COLOUR.Low }} />Low</span><span>Dashed ring = unverified</span><span className="legend-item"><i className="legend-dot" style={{ background: '#20b58c' }} />Providers</span>
        <span>Heat colours show <b>reported density</b> (green low · orange moderate · red high), not danger.</span>{!ctx.online && <span className="warn-text">Offline: map tiles may be missing.</span>}</div></div>
    {fNote && <p className="muted-line">{fNote} Showing {facilities.length} facilities.</p>}<SafetyNote /></>;
}
