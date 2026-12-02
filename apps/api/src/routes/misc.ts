import { Router } from 'express';
import { query } from '../db.js';
import { HttpError, h } from '../http.js';
import { estimateTravel } from '../matching.js';
import { getFacilities, getRoadRoutes, getWeather } from '../live.js';
import { haversineKm } from '../scoring.js';

export const miscRouter = Router();
const inIndia = (lat: number, lon: number) => Number.isFinite(lat) && Number.isFinite(lon) && lat >= 6 && lat <= 37 && lon >= 68 && lon <= 98;
const OPEN = `status NOT IN ('Resolved','Closed','Rejected')`;

miscRouter.get('/overview', h(async (req, res) => {
  const user = req.user!;
  const base = (await query<any>(
    `SELECT (SELECT COUNT(*)::int FROM incidents WHERE ${OPEN}) AS "openIncidents",
            (SELECT COUNT(*)::int FROM incidents WHERE ${OPEN} AND urgency>=8) AS "highUrgency",
            (SELECT COUNT(*)::int FROM providers) AS "providers",(SELECT COUNT(*)::int FROM providers WHERE verified) AS "verifiedProviders"`))[0];
  const out: any = { ...base, role: user.role };
  if (user.role === 'public') out.myReports = (await query<any>(`SELECT COUNT(*)::int AS c FROM incidents WHERE reporter_id=$1`, [user.id]))[0].c;
  if (user.role === 'coordinator') {
    Object.assign(out, (await query<any>(
      `SELECT (SELECT COUNT(*)::int FROM incidents WHERE ${OPEN} AND review_status='Needs review') AS "awaitingReview",
              (SELECT COUNT(*)::int FROM incidents WHERE ${OPEN} AND COALESCE(priority_override,priority_level) IN ('Critical','High')) AS "highPriority",
              (SELECT COUNT(*)::int FROM providers WHERE NOT verified) AS "unverifiedProviders",
              (SELECT COUNT(*)::int FROM allocations WHERE status='Recommended') AS "pendingRecommendations",
              (SELECT COUNT(*)::int FROM allocations WHERE status IN ('Approved','Assigned','Accepted','En route','Arrived')) AS "activeAllocations",
              (SELECT COALESCE(SUM(quantity_available),0)::int FROM resources) AS "unitsAvailable",
              (SELECT COALESCE(SUM(quantity_reserved),0)::int FROM resources) AS "unitsReserved"`))[0]);
  }
  if (user.role === 'provider' && user.providerId) {
    Object.assign(out, (await query<any>(
      `SELECT (SELECT COUNT(*)::int FROM allocations a JOIN resources r ON r.id=a.resource_id WHERE r.provider_id=$1 AND a.status IN ('Approved','Assigned')) AS "pendingRequests",
              (SELECT COUNT(*)::int FROM allocations a JOIN resources r ON r.id=a.resource_id WHERE r.provider_id=$1 AND a.status IN ('Accepted','En route','Arrived')) AS "activeRequests",
              (SELECT COALESCE(SUM(quantity_available),0)::int FROM resources WHERE provider_id=$1) AS "unitsAvailable",
              (SELECT COALESCE(SUM(quantity_reserved),0)::int FROM resources WHERE provider_id=$1) AS "unitsReserved",
              (SELECT COUNT(*)::int FROM resources WHERE provider_id=$1 AND GREATEST(updated_at,COALESCE(last_verified_at,updated_at)) < NOW() - INTERVAL '24 hours') AS "staleResources",
              (SELECT verified FROM providers WHERE id=$1) AS "verified"`, [user.providerId]))[0]);
  }
  res.json({ ...out, dataMode: 'DATABASE' });
}));

miscRouter.get('/live/weather', h(async (req, res) => {
  const lat = Number(req.query.lat ?? 12.9716), lon = Number(req.query.lon ?? 77.5946);
  if (!inIndia(lat, lon)) throw new HttpError(400, 'Coordinates must be within India.');
  try { res.json(await getWeather(lat, lon)); } catch (e: any) { res.status(502).json({ error: 'Live weather source unavailable.', detail: e.message, dataMode: 'UNAVAILABLE' }); }
}));

miscRouter.get('/live/facilities', h(async (req, res) => {
  const lat = Number(req.query.lat ?? 12.9716), lon = Number(req.query.lon ?? 77.5946), radius = Math.min(10000, Math.max(500, Number(req.query.radius ?? 5000)));
  if (!inIndia(lat, lon)) throw new HttpError(400, 'Coordinates must be within India.');
  try { res.json(await getFacilities(lat, lon, radius)); } catch (e: any) { res.status(502).json({ error: 'Live map data source unavailable.', detail: e.message, dataMode: 'UNAVAILABLE' }); }
}));

/** Road route estimate between two points (OSRM), with a clearly labelled straight-line fallback. */
miscRouter.get('/live/route', h(async (req, res) => {
  const [fLat, fLon, tLat, tLon] = ['fromLat', 'fromLon', 'toLat', 'toLon'].map(k => Number(req.query[k]));
  if (!inIndia(fLat, fLon) || !inIndia(tLat, tLon)) throw new HttpError(400, 'Coordinates must be within India.');
  const road = (await getRoadRoutes([{ id: 'a', lat: fLat, lon: fLon }], { lat: tLat, lon: tLon })).get('a');
  const route = road ?? estimateTravel(haversineKm(fLat, fLon, tLat, tLon));
  res.json({ ...route, note: road ? 'Road route from OSRM. Not live traffic.' : 'Straight-line estimate with a road-detour factor; the routing service was unavailable.' });
}));
