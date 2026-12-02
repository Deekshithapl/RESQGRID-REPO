/** Pure resource-matching engine: ranks candidates, builds a multi-provider plan and detects unmet needs. */
import { haversineKm, type Need, type ResourceType } from './scoring.js';

export type Candidate = {
  resourceId: string; providerId: string; providerName: string; providerType: string; providerVerified: boolean;
  lat: number; lon: number; resourceType: ResourceType;
  quantityAvailable: number; quantityTotal: number; quantityReserved: number;
  inventoryUpdatedAt: string | Date | null; lastVerifiedAt: string | Date | null; activeAllocations: number;
};
export type Travel = { distanceKm: number; durationMin: number; mode: 'ROAD_ROUTE_OSRM' | 'STRAIGHT_LINE_ESTIMATE' };
export type PlannedAllocation = {
  resourceId: string; providerId: string; providerName: string; resourceType: ResourceType; quantity: number; score: number;
  rationale: { reasons: string[]; warnings: string[]; breakdown: { label: string; points: number }[]; distanceKm: number; etaMinutes: number; etaMode: Travel['mode']; availableAtPlanTime: number; neededForThisResource: number };
};
export type Requirement = { resourceType: ResourceType; needed: number; committed: number; planned: number; unmet: number; availableNearby: number; candidates: number };
export type Plan = { allocations: PlannedAllocation[]; requirements: Requirement[]; unmet: { resourceType: ResourceType; quantity: number }[]; warnings: string[] };

export const MAX_SEARCH_RADIUS_KM = 60;
const HOME_TYPES: Partial<Record<ResourceType, string[]>> = {
  Ambulance: ['Hospital', 'Ambulance'], 'Medical team': ['Hospital', 'NGO'], 'Shelter beds': ['Shelter', 'NGO'],
  'Food kits': ['Food and water', 'NGO', 'Shelter'], 'Water kits': ['Food and water', 'NGO'], 'Rescue team': ['Rescue team', 'NGO'], Transport: ['Rescue team', 'Ambulance', 'NGO']
};

export function estimateTravel(straightKm: number): Travel {
  const road = straightKm * 1.35;                          // detour factor for roads
  return { distanceKm: round1(road), durationMin: Math.max(5, Math.round(road / 30 * 60)), mode: 'STRAIGHT_LINE_ESTIMATE' };
}

export function scoreCandidate(c: Candidate, needQty: number, travel: Travel, now = Date.now()) {
  const breakdown: { label: string; points: number }[] = [], reasons: string[] = [], warnings: string[] = [];
  const add = (label: string, points: number) => breakdown.push({ label, points: round1(points) });

  const dist = 30 * Math.exp(-travel.distanceKm / 12); add('Distance', dist);
  reasons.push(`${travel.distanceKm} km ${travel.mode === 'ROAD_ROUTE_OSRM' ? 'by road' : '(estimated road distance)'}, about ${travel.durationMin} min`);

  const coverage = Math.min(1, c.quantityAvailable / Math.max(1, needQty)); add('Availability vs need', 28 * coverage);
  reasons.push(coverage >= 1 ? `Can cover the full need (${c.quantityAvailable} available, ${needQty} needed)` : `Can cover part of the need (${c.quantityAvailable} of ${needQty})`);

  if (c.providerVerified) { add('Verified provider', 12); reasons.push('Provider verified by a coordinator'); }
  else { add('Verified provider', 0); warnings.push('Provider is not verified'); }

  const stamp = Math.max(c.inventoryUpdatedAt ? new Date(c.inventoryUpdatedAt).getTime() : 0, c.lastVerifiedAt ? new Date(c.lastVerifiedAt).getTime() : 0);
  const ageH = stamp ? (now - stamp) / 3_600_000 : Infinity;
  const fresh = ageH <= 6 ? 10 : ageH <= 24 ? 6 : ageH <= 72 ? 2 : -8; add('Inventory freshness', fresh);
  if (ageH <= 24) reasons.push(`Inventory confirmed ${Math.max(0, Math.round(ageH))} h ago`); else warnings.push(Number.isFinite(ageH) ? `Inventory last updated ${Math.round(ageH)} h ago; confirm before relying on it` : 'Inventory has never been confirmed');

  add('Provider capacity', Math.min(6, Math.log2(c.quantityTotal + 1) * 1.5));
  const ratio = c.quantityTotal ? c.quantityReserved / c.quantityTotal : 0;
  const load = -(8 * ratio) - (c.activeAllocations >= 3 ? 4 : 0); add('Existing assignments', load);
  if (c.quantityReserved > 0) reasons.push(`${c.quantityReserved} unit(s) already committed to other incidents`);
  const home = HOME_TYPES[c.resourceType]?.includes(c.providerType) ? 4 : 0; add('Provider type fit', home);

  const score = Math.max(0, Math.min(100, round1(breakdown.reduce((s, b) => s + b.points, 0))));
  return { score, breakdown, reasons, warnings };
}

export function buildPlan(args: {
  incident: { lat: number; lon: number };
  needs: Need[];
  committed: Partial<Record<ResourceType, number>>;      // already approved/in-progress for this incident
  candidates: Candidate[];
  travelByProvider: Map<string, Travel>;
  maxRadiusKm?: number; now?: number;
}): Plan {
  const { incident, needs, committed, candidates } = args;
  const radius = args.maxRadiusKm ?? MAX_SEARCH_RADIUS_KM;
  const allocations: PlannedAllocation[] = [], requirements: Requirement[] = [], warnings: string[] = [];
  const takenFromResource = new Map<string, number>();

  for (const need of needs) {
    const already = committed[need.resourceType] ?? 0;
    let remaining = Math.max(0, need.quantity - already);
    const pool = candidates.filter(c => c.resourceType === need.resourceType && c.quantityAvailable > 0)
      .map(c => {
        const straight = haversineKm(incident.lat, incident.lon, c.lat, c.lon);
        return { c, travel: args.travelByProvider.get(c.providerId) ?? estimateTravel(straight), straight };
      })
      .filter(x => x.straight <= radius);
    const availableNearby = pool.reduce((s, x) => s + x.c.quantityAvailable, 0);
    const ranked = pool.map(x => ({ ...x, s: scoreCandidate(x.c, Math.max(1, remaining || need.quantity), x.travel, args.now) })).sort((a, b) => b.s.score - a.s.score);

    let planned = 0;
    for (const r of ranked) {
      if (remaining <= 0) break;
      const free = r.c.quantityAvailable - (takenFromResource.get(r.c.resourceId) ?? 0);
      const qty = Math.min(free, remaining);
      if (qty <= 0) continue;
      takenFromResource.set(r.c.resourceId, (takenFromResource.get(r.c.resourceId) ?? 0) + qty);
      remaining -= qty; planned += qty;
      allocations.push({
        resourceId: r.c.resourceId, providerId: r.c.providerId, providerName: r.c.providerName, resourceType: need.resourceType, quantity: qty, score: r.s.score,
        rationale: { reasons: r.s.reasons, warnings: r.s.warnings, breakdown: r.s.breakdown, distanceKm: r.travel.distanceKm, etaMinutes: r.travel.durationMin, etaMode: r.travel.mode, availableAtPlanTime: r.c.quantityAvailable, neededForThisResource: need.quantity }
      });
    }
    requirements.push({ resourceType: need.resourceType, needed: need.quantity, committed: Math.min(already, need.quantity), planned, unmet: Math.max(0, need.quantity - Math.min(already, need.quantity) - planned), availableNearby, candidates: ranked.length });
    if (!ranked.length && need.quantity > already) warnings.push(`No ${need.resourceType} with available stock within ${radius} km.`);
  }
  const unmet = requirements.filter(r => r.unmet > 0).map(r => ({ resourceType: r.resourceType, quantity: r.unmet }));
  if (allocations.some(a => a.rationale.warnings.length)) warnings.push('Some recommended providers have warnings (unverified or stale inventory). Check each card before approving.');
  return { allocations, requirements, unmet, warnings };
}
const round1 = (n: number) => Math.round(n * 10) / 10;
