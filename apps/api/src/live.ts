const OVERPASS = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';

export async function getWeather(lat: number, lon: number) {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: String(lat), longitude: String(lon),
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,rain,showers,wind_speed_10m,wind_gusts_10m',
    hourly: 'precipitation_probability,precipitation,rain',
    forecast_days: '1', timezone: 'Asia/Kolkata'
  }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Weather source returned ${response.status}`);
  const data: any = await response.json();
  return {
    source: 'Open-Meteo',
    dataMode: 'LIVE_PUBLIC_API',
    lastUpdated: new Date().toISOString(),
    coordinates: { lat, lon },
    current: data.current,
    hourly: data.hourly ? {
      time: data.hourly.time?.slice(0, 8),
      precipitationProbability: data.hourly.precipitation_probability?.slice(0, 8),
      precipitation: data.hourly.precipitation?.slice(0, 8)
    } : null,
    note: 'Weather context only. This is not a verified emergency report or official warning.'
  };
}

export async function getFacilities(lat: number, lon: number, radius = 5000) {
  const query = `[out:json][timeout:20];(node["amenity"~"hospital|clinic|shelter|fire_station|police"](around:${radius},${lat},${lon});way["amenity"~"hospital|clinic|shelter|fire_station|police"](around:${radius},${lat},${lon});relation["amenity"~"hospital|clinic|shelter|fire_station|police"](around:${radius},${lat},${lon}););out center tags;`;
  const response = await fetch(OVERPASS, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'User-Agent': 'RESQGRID-student-prototype/0.1' },
    body: new URLSearchParams({ data: query }),
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error(`OpenStreetMap Overpass returned ${response.status}`);
  const data: any = await response.json();
  return {
    source: 'OpenStreetMap Overpass API',
    dataMode: 'LIVE_PUBLIC_API',
    lastUpdated: new Date().toISOString(),
    note: 'Mapped facilities only; existence, opening status, capacity and emergency availability are not verified.',
    facilities: (data.elements || []).map((e: any) => ({
      id: `${e.type}/${e.id}`,
      name: e.tags?.name || e.tags?.['name:en'] || 'Unnamed facility',
      type: e.tags?.amenity || 'facility',
      lat: e.lat ?? e.center?.lat,
      lon: e.lon ?? e.center?.lon,
      address: [e.tags?.['addr:street'], e.tags?.['addr:city']].filter(Boolean).join(', ') || null
    })).filter((x: any) => Number.isFinite(x.lat) && Number.isFinite(x.lon)).slice(0, 100)
  };
}

export type WeatherSummary = { rain: number | null; precipitation: number | null; windGusts: number | null; temperature: number | null; source: string; at: string };
export function summariseWeather(w: any): WeatherSummary | null {
  if (!w?.current) return null;
  const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return { rain: num(w.current.rain), precipitation: num(w.current.precipitation), windGusts: num(w.current.wind_gusts_10m), temperature: num(w.current.temperature_2m), source: 'Open-Meteo', at: w.lastUpdated || new Date().toISOString() };
}
/** Weather with a short timeout so incident submission never waits long on a third-party API. */
export async function getWeatherSummary(lat: number, lon: number): Promise<WeatherSummary | null> {
  try {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.search = new URLSearchParams({ latitude: String(lat), longitude: String(lon), current: 'precipitation,rain,wind_gusts_10m,temperature_2m', timezone: 'Asia/Kolkata' }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return null;
    const data: any = await response.json();
    return summariseWeather({ current: data.current, lastUpdated: new Date().toISOString() });
  } catch { return null; }
}

export type RouteLeg = { distanceKm: number; durationMin: number; mode: 'ROAD_ROUTE_OSRM' };
const OSRM = process.env.OSRM_URL || 'https://router.project-osrm.org';
/**
 * Road distance/duration from many origins to ONE destination using the public OSRM `table` service.
 * Returns a map keyed by the caller's id. Missing entries mean "fall back to the straight-line estimate".
 */
export async function getRoadRoutes(origins: { id: string; lat: number; lon: number }[], dest: { lat: number; lon: number }): Promise<Map<string, RouteLeg>> {
  const out = new Map<string, RouteLeg>();
  if (!origins.length || process.env.DISABLE_ROUTING === '1') return out;
  try {
    const coords = [`${dest.lon},${dest.lat}`, ...origins.map(o => `${o.lon},${o.lat}`)].join(';');
    const url = `${OSRM}/table/v1/driving/${coords}?sources=${origins.map((_, i) => i + 1).join(';')}&destinations=0&annotations=duration,distance`;
    const response = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'RESQGRID-student-prototype/0.2' } });
    if (!response.ok) return out;
    const data: any = await response.json();
    if (data.code !== 'Ok') return out;
    origins.forEach((o, i) => {
      const sec = data.durations?.[i]?.[0], meters = data.distances?.[i]?.[0];
      if (Number.isFinite(sec) && Number.isFinite(meters)) out.set(o.id, { distanceKm: Math.round(meters / 100) / 10, durationMin: Math.max(1, Math.round(sec / 60)), mode: 'ROAD_ROUTE_OSRM' });
    });
  } catch { /* network/timeout: caller falls back to estimates */ }
  return out;
}
