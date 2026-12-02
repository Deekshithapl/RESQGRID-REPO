/**
 * Pure decision-support logic (no I/O). Everything here is a transparent heuristic used to help a
 * human coordinator; it is NOT a validated triage model and never allocates anything by itself.
 */
export const INCIDENT_TYPES = ['Flood', 'Fire', 'Medical', 'Building collapse', 'Road blockage', 'Earthquake', 'Other'] as const;
export const RESOURCE_TYPES = ['Ambulance', 'Medical team', 'Shelter beds', 'Food kits', 'Water kits', 'Rescue team', 'Transport', 'Other'] as const;
export type IncidentType = typeof INCIDENT_TYPES[number];
export type ResourceType = typeof RESOURCE_TYPES[number];
export type Level = 'Critical' | 'High' | 'Moderate' | 'Low';
export const LEVELS: Level[] = ['Critical', 'High', 'Moderate', 'Low'];
export const OPEN_STATUSES_SQL = `('Resolved','Closed','Rejected')`;
export const DEFAULT_MAP_CENTRE = { lat: 12.9716, lon: 77.5946 };

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371, rad = (x: number) => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* ------------------------------------------------------------------ priority assessment */
export type Factor = { key: string; label: string; points: number; max: number; detail: string; met: boolean };
export type WeatherSnapshot = { rain?: number | null; precipitation?: number | null; windGusts?: number | null; at?: string } | null;
export type AssessmentInput = {
  incident: { type: IncidentType; urgency: number; peopleAffected: number; description: string; locationLabel: string; lat: number; lon: number; verificationStatus: string };
  reporterId: string | null;
  nearby: { distanceKm: number; type: string; reporterId: string | null }[];   // other OPEN incidents within ~2 km
  observations: { kind: string; userId: string; distanceKm: number | null }[];
  evidenceCount: number;
  weather: WeatherSnapshot;
  peopleVerified?: boolean;
  possibleDuplicate?: boolean;
};
export type Assessment = {
  score: number; level: Level; factors: Factor[];
  confidence: { score: number; label: 'Low' | 'Medium' | 'High'; reasons: string[] };
  missingInfo: string[]; reviewRequired: true; caveat: string;
};

const TYPE_POINTS: Record<IncidentType, number> = { 'Building collapse': 15, Earthquake: 15, Fire: 14, Medical: 13, Flood: 11, 'Road blockage': 4, Other: 5 };
const THREAT_TERMS = ['trapped', 'unconscious', 'not breathing', 'bleeding', 'drowning', 'collapsed', 'explosion', 'electrocut', 'gas leak', 'spreading', 'children', 'elderly', 'pregnant', 'unable to leave', 'cannot leave', "can't leave", 'stuck', 'missing'];
export const levelFromScore = (s: number): Level => s >= 65 ? 'Critical' : s >= 45 ? 'High' : s >= 25 ? 'Moderate' : 'Low';
export const effectiveLevel = (computed: Level, override?: Level | null): Level => override || computed;

export function assessIncident(input: AssessmentInput): Assessment {
  const { incident: inc, nearby, observations, evidenceCount, weather } = input;
  const text = (inc.description || '').toLowerCase();
  const matched = THREAT_TERMS.filter(t => text.includes(t));

  // 1. Immediate threat to life (max 35)
  const threatPts = Math.min(35, inc.urgency * 3 + Math.min(5, matched.length * 2.5));
  // 2. Scale of impact (max 20)
  const peoplePts = Math.min(20, Math.round(Math.log2(Math.max(0, inc.peopleAffected) + 1) * 3.2));
  // 3. Category (max 15)
  const typePts = TYPE_POINTS[inc.type] ?? 5;
  // 4. Geographic concentration (max 15)
  const reporters = new Set(nearby.map((n, i) => n.reporterId || `anon-${i}`));
  const sameTypeNearby = nearby.filter(n => n.type === inc.type).length;
  const concPts = Math.min(15, reporters.size * 3);
  // 5. Weather context (max 10)
  let weatherPts = 0, weatherDetail = 'Weather data unavailable.';
  if (weather) {
    const rain = Number(weather.rain ?? weather.precipitation ?? 0) || 0;
    const gust = Number(weather.windGusts ?? 0) || 0;
    if (inc.type === 'Flood') { weatherPts = Math.min(10, rain * 2.5); weatherDetail = `Current rainfall ${rain.toFixed(1)} mm/h.`; }
    else if (inc.type === 'Fire') { weatherPts = Math.min(6, Math.max(0, gust - 15) / 4); weatherDetail = `Wind gusts ${gust.toFixed(0)} km/h.`; }
    else weatherDetail = 'Weather is not used for this category.';
  }

  const factors: Factor[] = [
    { key: 'threat', label: 'Immediate threat', points: round1(threatPts), max: 35, met: inc.urgency >= 7 || matched.length > 0,
      detail: `Reported urgency ${inc.urgency}/10${matched.length ? `; description mentions: ${matched.slice(0, 4).join(', ')}` : ''}.` },
    { key: 'people', label: 'People affected', points: peoplePts, max: 20, met: inc.peopleAffected >= 5,
      detail: `${inc.peopleAffected} people reported affected${input.peopleVerified ? ' (confirmed by coordinator)' : ' (self-reported, unverified)'}.` },
    { key: 'category', label: 'Incident category', points: typePts, max: 15, met: typePts >= 11, detail: `${inc.type}.` },
    { key: 'concentration', label: 'Geographic concentration', points: concPts, max: 15, met: reporters.size > 0,
      detail: reporters.size ? `${reporters.size} other open report(s) within 2 km${sameTypeNearby ? `, ${sameTypeNearby} of the same type` : ''}.` : 'No other open reports within 2 km.' },
    { key: 'weather', label: 'Weather conditions', points: round1(weatherPts), max: 10, met: weatherPts >= 2, detail: weatherDetail }
  ];
  const score = Math.max(1, Math.min(100, Math.round(factors.reduce((s, f) => s + f.points, 0))));

  const confidence = assessConfidence(input);
  const missingInfo = missingInformation(input, confidence.label);
  return {
    score, level: levelFromScore(score), factors, confidence, missingInfo, reviewRequired: true,
    caveat: 'Experimental decision-support score. It is not a validated triage model and must not decide who receives help without human review.'
  };
}

export function assessConfidence(input: AssessmentInput) {
  const { incident: inc, observations, evidenceCount, weather } = input;
  const reasons: string[] = [];
  if (inc.verificationStatus === 'Rejected') return { score: 0, label: 'Low' as const, reasons: ['Report was rejected by a coordinator.'] };
  let score = 20; reasons.push('Base: single submitted report (+20).');
  if (inc.verificationStatus === 'Verified') { score += 35; reasons.push('Verified by a coordinator (+35).'); }

  let community = 0;
  for (const o of observations) {
    if (o.kind === 'confirm' || o.kind === 'independent_observation') {
      const located = o.distanceKm !== null && o.distanceKm <= 3;
      community += located ? 10 : 4;
    }
  }
  community = Math.min(30, community);
  if (community) { score += community; reasons.push(`Community observations (+${community}).`); }

  const wrong = observations.filter(o => o.kind === 'wrong_location').length;
  if (wrong) { const pen = Math.min(30, wrong * 15); score -= pen; reasons.push(`${wrong} report(s) dispute the location (-${pen}).`); }

  if (evidenceCount > 0) { const e = evidenceCount >= 2 ? 15 : 10; score += e; reasons.push(`${evidenceCount} photo(s) attached (+${e}).`); }

  const corroborators = new Set(input.nearby.filter(n => n.type === inc.type && n.distanceKm <= 0.5 && n.reporterId && n.reporterId !== input.reporterId).map(n => n.reporterId));
  if (corroborators.size) { const c = Math.min(16, corroborators.size * 8); score += c; reasons.push(`${corroborators.size} independent report(s) of the same type within 500 m (+${c}).`); }

  if ((inc.description || '').trim().length >= 40) { score += 5; reasons.push('Detailed description (+5).'); }
  if (inc.type === 'Flood' && weather && Number(weather.rain ?? weather.precipitation ?? 0) > 0.5) { score += 5; reasons.push('Current rainfall is consistent with a flood report (+5).'); }

  score = Math.max(0, Math.min(100, score));
  return { score, label: (score < 35 ? 'Low' : score < 65 ? 'Medium' : 'High') as 'Low' | 'Medium' | 'High', reasons };
}

export function missingInformation(input: AssessmentInput, confLabel: string): string[] {
  const { incident: inc, observations, evidenceCount, weather } = input;
  const out: string[] = [];
  const verified = inc.verificationStatus === 'Verified';
  if (!verified) out.push('Incident severity has not been verified.');
  if (!verified && !input.peopleVerified) out.push('Number of people affected is self-reported and unverified.');
  if ((inc.description || '').trim().length < 20) out.push('Description is missing or very short.');
  if (Math.abs(inc.lat - DEFAULT_MAP_CENTRE.lat) < 1e-4 && Math.abs(inc.lon - DEFAULT_MAP_CENTRE.lon) < 1e-4) out.push('Coordinates match the default map centre; confirm the exact location.');
  if ((inc.locationLabel || '').trim().length < 5) out.push('Location description is vague.');
  if (evidenceCount === 0) out.push('No photo evidence attached.');
  if (!weather && (inc.type === 'Flood' || inc.type === 'Fire')) out.push('Weather context unavailable.');
  if (inc.peopleAffected === 0 && ['Flood', 'Fire', 'Medical', 'Building collapse', 'Earthquake'].includes(inc.type)) out.push('People affected is 0; confirm whether anyone is at risk.');
  const wrong = observations.filter(o => o.kind === 'wrong_location').length;
  if (wrong) out.push(`${wrong} community report(s) say the location is incorrect.`);
  if (input.possibleDuplicate) out.push('This may duplicate an existing nearby report.');
  if (confLabel === 'Low' && !verified) out.push('Low confidence: treat as unconfirmed until verified.');
  return out;
}
const round1 = (n: number) => Math.round(n * 10) / 10;

/* ------------------------------------------------------------------ report analysis (rule-based fallback) */
export type ReportAnalysis = {
  category: IncidentType | null; summary: string; immediateNeeds: string[]; peopleAffected: number | null;
  missingInformation: string[]; followUpQuestions: string[]; urgencyHint: 'low' | 'medium' | 'high' | null;
  mode: 'RULE_BASED' | 'GEMINI_ASSISTED'; note: string;
};
const CATEGORY_TERMS: Record<Exclude<IncidentType, 'Other'>, string[]> = {
  'Building collapse': ['building collapse', 'collapsed building', 'wall collapse', 'roof collapse', 'structure collapsed', 'rubble', 'debris', 'trapped under'],
  Fire: ['fire', 'smoke', 'burning', 'blaze', 'flames', 'short circuit', 'explosion'],
  Flood: ['flood', 'waterlogg', 'water level', 'inundat', 'overflow', 'submerged', 'rising water', 'water entering', 'knee-deep', 'waist-deep'],
  Earthquake: ['earthquake', 'tremor', 'quake', 'aftershock'],
  Medical: ['injured', 'injury', 'bleeding', 'unconscious', 'heart attack', 'chest pain', 'ambulance', 'not breathing', 'fainted', 'seizure', 'overdose', 'labour pain', 'medical'],
  'Road blockage': ['road blocked', 'blocked road', 'road is blocked', 'fallen tree', 'tree fell', 'landslide', 'obstruct', 'blocking the road']
};
const CATEGORY_ORDER: Exclude<IncidentType, 'Other'>[] = ['Building collapse', 'Fire', 'Flood', 'Earthquake', 'Medical', 'Road blockage'];
const NEEDS_BY_CATEGORY: Record<IncidentType, string[]> = {
  Flood: ['Rescue / evacuation support', 'Drinking water and food', 'Temporary shelter'],
  Fire: ['Fire response', 'Medical support for burns or smoke inhalation', 'Evacuation'],
  Medical: ['Ambulance or medical team'],
  'Building collapse': ['Search-and-rescue team', 'Medical team', 'Ambulance'],
  Earthquake: ['Search-and-rescue team', 'Shelter', 'Medical team'],
  'Road blockage': ['Obstruction clearing', 'Traffic diversion'],
  Other: ['Assessment by a responder']
};

export function detectCategory(text: string): IncidentType | null {
  const t = text.toLowerCase();
  let best: IncidentType | null = null, bestHits = 0;
  for (const cat of CATEGORY_ORDER) {
    const hits = CATEGORY_TERMS[cat].filter(k => t.includes(k)).length;
    if (hits > bestHits) { best = cat; bestHits = hits; }
  }
  return best;
}
export function extractExplicitPeople(text: string): number | null {
  const re = /(\d{1,5})\s*\+?\s*(?:people|persons|person|residents|children|kids|workers|passengers|villagers|individuals|patients|students|injured)\b/gi;
  const re2 = /(\d{1,5})\s*(?:are|were|have been|people are)?\s*(?:trapped|injured|missing|stranded)\b/gi;
  let max: number | null = null, m: RegExpExecArray | null;
  for (const r of [re, re2]) { while ((m = r.exec(text))) { const n = Number(m[1]); if (n >= 0 && n <= 100000) max = Math.max(max ?? 0, n); } }
  return max;
}

export function analyzeRuleBased(description: string): ReportAnalysis {
  const text = (description || '').trim();
  const lower = text.toLowerCase();
  const category = detectCategory(text);
  const people = extractExplicitPeople(text);
  const needs = [...NEEDS_BY_CATEGORY[category ?? 'Other']];
  if (/(trapped|stuck|unable to leave|cannot leave|can't leave)/.test(lower)) needs.unshift('Rescue / extraction');
  if (/(elderly|children|kids|pregnant|disabled|infant)/.test(lower)) needs.push('Priority assistance for vulnerable people');
  const missing: string[] = [], followUps: string[] = [];
  if (people === null) { missing.push('Number of people affected'); followUps.push('Roughly how many people are affected or at risk?'); }
  if (!/(since|ago|minutes|hours|morning|night|just now|started|began|today|yesterday)/.test(lower)) { missing.push('When it started'); followUps.push('When did this start?'); }
  if (!/(injur|hurt|danger|safe|trapped|bleed|casualt)/.test(lower)) { missing.push('Whether anyone is injured or in immediate danger'); followUps.push('Is anyone injured or in immediate danger?'); }
  if (!/(worse|rising|spreading|stable|increas|decreas|subsid)/.test(lower)) { missing.push('Whether the situation is getting worse'); followUps.push('Is the situation getting worse, staying the same, or improving?'); }
  if (/(families|households|houses|homes|apartments)/.test(lower) && people === null) followUps.push('About how many people live in the affected houses?');
  const highTerms = /(trapped|unconscious|not breathing|bleeding|drowning|collapsed|explosion|spreading|gas leak)/.test(lower);
  const medTerms = category !== null;
  const firstSentence = text.split(/(?<=[.!?])\s+/)[0] || text;
  return {
    category,
    summary: text ? (firstSentence.length > 220 ? firstSentence.slice(0, 217) + '…' : firstSentence) : '',
    immediateNeeds: [...new Set(needs)].slice(0, 6),
    peopleAffected: people,
    missingInformation: missing,
    followUpQuestions: followUps.slice(0, 5),
    urgencyHint: !text ? null : highTerms ? 'high' : medTerms ? 'medium' : null,
    mode: 'RULE_BASED',
    note: 'Suggestions come from keyword rules. Please confirm them; a coordinator reviews every report.'
  };
}

/* ------------------------------------------------------------------ default resource needs */
export type Need = { resourceType: ResourceType; quantity: number };
export function defaultNeeds(type: IncidentType, peopleAffected: number): Need[] {
  const p = Math.max(1, Math.floor(peopleAffected || 0));
  const ceil = (a: number, b: number) => Math.max(1, Math.ceil(a / b));
  switch (type) {
    case 'Flood': return [{ resourceType: 'Rescue team', quantity: ceil(p, 25) }, { resourceType: 'Water kits', quantity: p }, { resourceType: 'Food kits', quantity: p }, ...(p >= 10 ? [{ resourceType: 'Shelter beds' as ResourceType, quantity: p }] : [])];
    case 'Fire': return [{ resourceType: 'Rescue team', quantity: p > 20 ? 2 : 1 }, { resourceType: 'Ambulance', quantity: Math.min(5, ceil(p, 4)) }, { resourceType: 'Medical team', quantity: 1 }];
    case 'Medical': return [{ resourceType: 'Ambulance', quantity: Math.min(4, ceil(p, 2)) }, ...(p >= 5 ? [{ resourceType: 'Medical team' as ResourceType, quantity: 1 }] : [])];
    case 'Building collapse': return [{ resourceType: 'Rescue team', quantity: Math.max(2, ceil(p, 10)) }, { resourceType: 'Ambulance', quantity: Math.min(6, ceil(p, 3)) }, { resourceType: 'Medical team', quantity: 1 }];
    case 'Earthquake': return [{ resourceType: 'Rescue team', quantity: ceil(p, 20) }, { resourceType: 'Medical team', quantity: ceil(p, 30) }, { resourceType: 'Shelter beds', quantity: p }, { resourceType: 'Food kits', quantity: p }, { resourceType: 'Water kits', quantity: p }];
    case 'Road blockage': return [{ resourceType: 'Rescue team', quantity: 1 }, ...(peopleAffected > 0 ? [{ resourceType: 'Transport' as ResourceType, quantity: 1 }] : [])];
    default: return [{ resourceType: 'Rescue team', quantity: 1 }];
  }
}

/* ------------------------------------------------------------------ clustering */
export type ClusterInput = { id: string; type: string; lat: number; lon: number; reporterId: string | null; priorityScore: number | null };
export type Cluster = { key: string; type: string; count: number; distinctReporters: number; lat: number; lon: number; radiusKm: number; maxScore: number; incidentIds: string[] };
/** Single-linkage grouping of OPEN reports of the same type that lie within `linkKm` of each other. */
export function detectClusters(items: ClusterInput[], linkKm = 1.5, minSize = 2): Cluster[] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]));
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    if (items[i].type === items[j].type && haversineKm(items[i].lat, items[i].lon, items[j].lat, items[j].lon) <= linkKm) parent[find(i)] = find(j);
  }
  const groups = new Map<number, number[]>();
  items.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) || []), i]); });
  const clusters: Cluster[] = [];
  for (const idxs of groups.values()) {
    if (idxs.length < minSize) continue;
    const members = idxs.map(i => items[i]);
    const lat = members.reduce((s, m) => s + m.lat, 0) / members.length;
    const lon = members.reduce((s, m) => s + m.lon, 0) / members.length;
    const ids = members.map(m => m.id).sort();
    clusters.push({
      key: `${members[0].type}:${ids[0].slice(0, 8)}`, type: members[0].type, count: members.length,
      distinctReporters: new Set(members.map((m, i) => m.reporterId || `anon-${i}`)).size,
      lat, lon, radiusKm: Math.max(0.2, ...members.map(m => haversineKm(lat, lon, m.lat, m.lon))),
      maxScore: Math.max(0, ...members.map(m => m.priorityScore ?? 0)), incidentIds: ids
    });
  }
  return clusters.sort((a, b) => b.count - a.count || b.maxScore - a.maxScore);
}
