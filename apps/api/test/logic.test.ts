import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { signToken, verifyToken } from '../src/auth.js';
import { analyzeRuleBased, assessIncident, defaultNeeds, detectClusters, extractExplicitPeople, levelFromScore } from '../src/scoring.js';
import { buildPlan, estimateTravel, type Candidate } from '../src/matching.js';

const SECRET = 'x'.repeat(40);

test('JWT: round trip, expiry, tampering, alg:none and wrong secret are handled', () => {
  const t = signToken({ sub: 'u1', role: 'coordinator', tv: 0 }, 60, SECRET, 1_000_000);
  assert.equal(verifyToken(t, SECRET, 1_000_000 + 30_000)?.sub, 'u1');
  assert.equal(verifyToken(t, SECRET, 1_000_000 + 61_000), null, 'expired');
  assert.equal(verifyToken(t, 'y'.repeat(40), 1_000_000), null, 'wrong secret');
  const [h, p, s] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'u1', role: 'coordinator', tv: 0, iat: 1, exp: 9e9 })).toString('base64url');
  assert.equal(verifyToken(`${h}.${forged}.${s}`, SECRET, 1_000_000), null, 'payload tampering');
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  assert.equal(verifyToken(`${none}.${p}.`, SECRET, 1_000_000), null, 'alg none');
  const badRole = signToken({ sub: 'u', role: 'admin' as any, tv: 0 }, 60, SECRET, 1_000_000);
  assert.equal(verifyToken(badRole, SECRET, 1_000_000), null, 'unknown role');
  assert.equal(verifyToken('garbage', SECRET), null);
  void crypto;
});

const base = (over: any = {}) => ({
  incident: { type: 'Flood' as const, urgency: 8, peopleAffected: 35, description: 'Water level rising, families unable to leave.', locationLabel: 'Indiranagar 80ft road', lat: 12.97, lon: 77.64, verificationStatus: 'Unverified', ...over.incident },
  reporterId: 'r1', nearby: [], observations: [], evidenceCount: 0, weather: null, ...over
});

test('priority: transparent factors sum to the score and unverified data is flagged', () => {
  const a = assessIncident(base());
  assert.equal(a.score, Math.round(a.factors.reduce((s, f) => s + f.points, 0)));
  assert.ok(['High', 'Critical'].includes(a.level));
  assert.equal(a.reviewRequired, true);
  assert.ok(a.missingInfo.some(m => /severity/.test(m)));
  assert.ok(a.missingInfo.some(m => /No photo/.test(m)));
  assert.ok(a.missingInfo.some(m => /Weather/.test(m)));
});

test('priority: concentration and rain raise the score; levels have sane thresholds', () => {
  const quiet = assessIncident(base()).score;
  const busy = assessIncident(base({ nearby: [{ distanceKm: 1, type: 'Flood', reporterId: 'a' }, { distanceKm: 1.2, type: 'Flood', reporterId: 'b' }], weather: { rain: 3 } })).score;
  assert.ok(busy > quiet);
  assert.equal(levelFromScore(70), 'Critical'); assert.equal(levelFromScore(50), 'High'); assert.equal(levelFromScore(30), 'Moderate'); assert.equal(levelFromScore(5), 'Low');
});

test('confidence: verification, community, evidence raise it; disputes lower it; rejected is zero', () => {
  const lo = assessIncident(base()).confidence;
  const hi = assessIncident(base({ incident: { verificationStatus: 'Verified' }, evidenceCount: 2, observations: [{ kind: 'confirm', userId: 'a', distanceKm: 0.5 }, { kind: 'confirm', userId: 'b', distanceKm: 1 }] })).confidence;
  const disputed = assessIncident(base({ observations: [{ kind: 'wrong_location', userId: 'a', distanceKm: 0.2 }] })).confidence;
  assert.ok(hi.score > lo.score && lo.score > disputed.score);
  assert.equal(hi.label, 'High');
  assert.equal(assessIncident(base({ incident: { verificationStatus: 'Rejected' } })).confidence.score, 0);
  // a reporter cannot be counted as their own corroborator
  const self = assessIncident(base({ nearby: [{ distanceKm: 0.1, type: 'Flood', reporterId: 'r1' }] })).confidence;
  assert.equal(self.score, lo.score);
});

test('default map centre coordinates produce a location warning', () => {
  const a = assessIncident(base({ incident: { lat: 12.9716, lon: 77.5946 } }));
  assert.ok(a.missingInfo.some(m => /default map centre/.test(m)));
});

test('analysis: category, explicit people only, follow-up questions (your flood example)', () => {
  const r = analyzeRuleBased('There is severe flooding near a residential area. Several houses are affected, and people are unable to leave.');
  assert.equal(r.category, 'Flood');
  assert.equal(r.peopleAffected, null, 'must not invent a head-count');
  assert.ok(r.missingInformation.includes('Number of people affected'));
  assert.ok(r.immediateNeeds.some(n => /Rescue/.test(n)));
  assert.equal(r.urgencyHint, 'medium');
  assert.equal(extractExplicitPeople('about 12 people and 3 children trapped'), 12);
  assert.equal(analyzeRuleBased('Building collapsed, 4 people trapped under rubble').category, 'Building collapse');
  assert.equal(analyzeRuleBased('nothing relevant here at all').category, null);
});

test('default needs scale with people and never return zero', () => {
  assert.deepEqual(defaultNeeds('Medical', 1), [{ resourceType: 'Ambulance', quantity: 1 }]);
  const flood = defaultNeeds('Flood', 50);
  assert.equal(flood.find(n => n.resourceType === 'Rescue team')!.quantity, 2);
  assert.equal(flood.find(n => n.resourceType === 'Food kits')!.quantity, 50);
  assert.ok(defaultNeeds('Other', 0).every(n => n.quantity >= 1));
});

test('clusters: same-type reports within 1.5 km group; other types and far reports do not', () => {
  const items = [
    { id: 'a1', type: 'Flood', lat: 12.9784, lon: 77.6408, reporterId: 'u1', priorityScore: 50 },
    { id: 'a2', type: 'Flood', lat: 12.9800, lon: 77.6420, reporterId: 'u2', priorityScore: 60 },
    { id: 'a3', type: 'Flood', lat: 12.9790, lon: 77.6415, reporterId: 'u3', priorityScore: 40 },
    { id: 'b1', type: 'Fire', lat: 12.9790, lon: 77.6410, reporterId: 'u4', priorityScore: 70 },
    { id: 'c1', type: 'Flood', lat: 13.1, lon: 77.7, reporterId: 'u5', priorityScore: 20 }
  ];
  const c = detectClusters(items);
  assert.equal(c.length, 1);
  assert.equal(c[0].count, 3); assert.equal(c[0].distinctReporters, 3); assert.equal(c[0].maxScore, 60);
});

const cand = (o: Partial<Candidate>): Candidate => ({
  resourceId: 'r', providerId: 'p', providerName: 'P', providerType: 'Rescue team', providerVerified: true, lat: 12.97, lon: 77.59, resourceType: 'Rescue team',
  quantityAvailable: 1, quantityTotal: 4, quantityReserved: 0, inventoryUpdatedAt: new Date(), lastVerifiedAt: new Date(), activeAllocations: 0, ...o
});

test('matching: bigger-capacity provider beats the closer one that cannot cover the need (A vs B example)', () => {
  const incident = { lat: 12.9716, lon: 77.5946 };
  const A = cand({ resourceId: 'rA', providerId: 'A', providerName: 'Provider A', lat: 12.9896, lon: 77.5946, quantityAvailable: 1 });  // ~2 km
  const B = cand({ resourceId: 'rB', providerId: 'B', providerName: 'Provider B', lat: 12.9716, lon: 77.6396, quantityAvailable: 4, quantityTotal: 6 }); // ~5 km
  const travel = new Map([['A', { distanceKm: 2, durationMin: 6, mode: 'ROAD_ROUTE_OSRM' as const }], ['B', { distanceKm: 5, durationMin: 12, mode: 'ROAD_ROUTE_OSRM' as const }]]);
  const plan = buildPlan({ incident, needs: [{ resourceType: 'Rescue team', quantity: 2 }], committed: {}, candidates: [A, B], travelByProvider: travel });
  assert.equal(plan.allocations[0].providerId, 'B');
  assert.equal(plan.allocations.length, 1);
  assert.equal(plan.allocations[0].quantity, 2);
  assert.deepEqual(plan.unmet, []);
});

test('matching: shortage is reported as unmet needs, split across providers, never exceeding stock', () => {
  const incident = { lat: 12.9716, lon: 77.5946 };
  const plan = buildPlan({
    incident,
    needs: [{ resourceType: 'Rescue team', quantity: 2 }, { resourceType: 'Ambulance', quantity: 1 }, { resourceType: 'Food kits', quantity: 50 }],
    committed: {},
    candidates: [
      cand({ resourceId: 'rt', providerId: 'p1', quantityAvailable: 1 }),
      cand({ resourceId: 'am', providerId: 'p2', providerType: 'Hospital', resourceType: 'Ambulance', quantityAvailable: 1 }),
      cand({ resourceId: 'f1', providerId: 'p3', providerType: 'Food and water', resourceType: 'Food kits', quantityAvailable: 12, quantityTotal: 20 }),
      cand({ resourceId: 'f2', providerId: 'p4', providerType: 'NGO', resourceType: 'Food kits', quantityAvailable: 8, quantityTotal: 20 })
    ],
    travelByProvider: new Map()
  });
  const req = Object.fromEntries(plan.requirements.map(r => [r.resourceType, r]));
  assert.equal(req['Rescue team'].unmet, 1); assert.equal(req['Ambulance'].unmet, 0); assert.equal(req['Food kits'].unmet, 30);
  assert.equal(req['Food kits'].availableNearby, 20);
  assert.deepEqual(plan.unmet.map(u => `${u.quantity} ${u.resourceType}`).sort(), ['1 Rescue team', '30 Food kits']);
  const perResource: Record<string, number> = {};
  for (const a of plan.allocations) perResource[a.resourceId] = (perResource[a.resourceId] || 0) + a.quantity;
  assert.ok(perResource['f1'] <= 12 && perResource['f2'] <= 8);
});

test('matching: already-committed units reduce the remaining need; far providers are excluded; stale/unverified warn', () => {
  const incident = { lat: 12.9716, lon: 77.5946 };
  const full = buildPlan({ incident, needs: [{ resourceType: 'Rescue team', quantity: 2 }], committed: { 'Rescue team': 2 }, candidates: [cand({})], travelByProvider: new Map() });
  assert.equal(full.allocations.length, 0); assert.equal(full.requirements[0].unmet, 0);
  const far = buildPlan({ incident, needs: [{ resourceType: 'Rescue team', quantity: 1 }], committed: {}, candidates: [cand({ lat: 19.07, lon: 72.87 })], travelByProvider: new Map() });
  assert.equal(far.allocations.length, 0); assert.equal(far.unmet[0].quantity, 1); assert.ok(far.warnings.some(w => /within 60 km/.test(w)));
  const weak = buildPlan({ incident, needs: [{ resourceType: 'Rescue team', quantity: 1 }], committed: {}, candidates: [cand({ providerVerified: false, inventoryUpdatedAt: new Date(Date.now() - 5 * 864e5), lastVerifiedAt: null })], travelByProvider: new Map() });
  const w = weak.allocations[0].rationale.warnings.join(' ');
  assert.match(w, /not verified/); assert.match(w, /Inventory last updated/);
  assert.equal(estimateTravel(10).mode, 'STRAIGHT_LINE_ESTIMATE');
});
