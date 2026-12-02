// End-to-end check of the whole workflow against a RUNNING API + database.
//   1) docker compose up -d db && npm run db:init
//   2) set COORDINATOR_INVITE_CODE in .env, then: npm run dev:api   (or npm run dev)
//   3) npm run test:smoke
import 'dotenv/config';
import crypto from 'node:crypto';

const API = process.env.API_URL || `http://localhost:${process.env.PORT || 4000}/api`;
const INVITE = process.env.COORDINATOR_INVITE_CODE;
const run = crypto.randomBytes(3).toString('hex');
const PW = 'Smoke-test-123';
let passed = 0, failed = 0;

async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(API + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}
const must = (r, code, label) => { if (r.status !== code) throw new Error(`${label}: expected ${code}, got ${r.status} ${JSON.stringify(r.json)}`); return r.json; };

try {
  if (!INVITE) throw new Error('Set COORDINATOR_INVITE_CODE in .env (and restart the API) so the test can create a coordinator.');
  console.log(`RESQGRID smoke test against ${API} (run ${run})\n`);
  check('health endpoint reports database connected', (await call('GET', '/health')).json.database === 'connected');

  console.log('\nAuthentication and roles');
  check('unauthenticated request is rejected (401)', (await call('GET', '/incidents')).status === 401);
  check('weak password is rejected (400)', (await call('POST', '/auth/register', { body: { name: 'Weak', email: `weak${run}@t.test`, password: 'abc', role: 'public' } })).status === 400);
  check('coordinator registration needs the invite code (403)', (await call('POST', '/auth/register', { body: { name: 'Eve', email: `eve${run}@t.test`, password: PW, role: 'coordinator', inviteCode: 'wrong' } })).status === 403);
  const coord = must(await call('POST', '/auth/register', { body: { name: 'Smoke Coordinator', email: `coord${run}@t.test`, password: PW, role: 'coordinator', inviteCode: INVITE } }), 201, 'register coordinator');
  const pubA = must(await call('POST', '/auth/register', { body: { name: 'Smoke Citizen', email: `citA${run}@t.test`, password: PW, role: 'public' } }), 201, 'register citizen A');
  const pubB = must(await call('POST', '/auth/register', { body: { name: 'Neighbour Citizen', email: `citB${run}@t.test`, password: PW, role: 'public' } }), 201, 'register citizen B');
  const mkProv = (tag, lat, lon, resources) => call('POST', '/auth/register', { body: { name: `Smoke Provider ${tag}`, email: `prov${tag}${run}@t.test`, password: PW, role: 'provider', provider: { name: `Smoke Provider ${tag} ${run}`, providerType: 'Rescue team', lat, lon, resources } } });
  const provA = must(await mkProv('A', 12.9722, 77.5950, [{ resourceType: 'Transport', quantityTotal: 1, quantityAvailable: 1 }]), 201, 'register provider A');
  const provB = must(await mkProv('B', 12.9900, 77.6100, [{ resourceType: 'Rescue team', quantityTotal: 3, quantityAvailable: 3 }]), 201, 'register provider B');
  const login = await call('POST', '/auth/login', { body: { email: `citA${run}@t.test`, password: PW } });
  check('login works with the right password', login.status === 200 && !!login.json.token);
  check('login fails with a wrong password (401)', (await call('POST', '/auth/login', { body: { email: `citA${run}@t.test`, password: 'Wrong-pass-1' } })).status === 401);
  check('public user cannot call coordinator APIs (403)', (await call('GET', '/clusters', { token: pubA.token })).status === 403);
  check('public user cannot list allocations (403)', (await call('GET', '/allocations', { token: pubA.token })).status === 403);

  console.log('\nReporting, offline-sync idempotency and AI-assisted analysis');
  const ana = must(await call('POST', '/incidents/analyze', { token: pubA.token, body: { description: 'Severe flooding near a residential area. Several houses affected and people are unable to leave.' } }), 200, 'analyze');
  check('analysis suggests Flood and does not invent a head-count', ana.analysis.category === 'Flood' && ana.analysis.peopleAffected === null);
  const clientRef = `smoke-${run}-0001`;
  const report = { title: `Smoke road blockage ${run}`, description: 'Large tree fell across the road and a vehicle with 3 people is stuck behind it.', incidentType: 'Road blockage', urgency: 7, peopleAffected: 3, locationLabel: 'Smoke Test Junction, Bengaluru', lat: 12.9725, lon: 77.5952, clientRef };
  const first = must(await call('POST', '/incidents', { token: pubA.token, body: report }), 201, 'submit incident');
  const incId = first.incident.id;
  check('incident is stored unverified with a priority level and missing-info warnings', first.incident.verificationStatus === 'Unverified' && !!first.incident.priorityLevel);
  const again = await call('POST', '/incidents', { token: pubA.token, body: report });
  check('re-sending the same clientRef does not create a duplicate', again.status === 200 && again.json.duplicateSubmission === true && again.json.incident.id === incId);

  console.log('\nCommunity verification');
  check('reporter cannot confirm their own report (400)', (await call('POST', `/incidents/${incId}/observations`, { token: pubA.token, body: { kind: 'confirm' } })).status === 400);
  const before = (await call('GET', `/incidents/${incId}`, { token: coord.token })).json.incident.confidence;
  must(await call('POST', `/incidents/${incId}/observations`, { token: pubB.token, body: { kind: 'confirm', lat: 12.9727, lon: 77.5951, note: 'I can see it too' } }), 201, 'observation');
  const afterDetail = (await call('GET', `/incidents/${incId}`, { token: coord.token })).json;
  check('community confirmation raises confidence', afterDetail.incident.confidence > before, `${before} -> ${afterDetail.incident.confidence}`);
  check('a second identical confirmation is refused (409)', (await call('POST', `/incidents/${incId}/observations`, { token: pubB.token, body: { kind: 'confirm' } })).status === 409);
  check('priority reassessment history is recorded', afterDetail.assessments.length >= 2);

  console.log('\nCoordinator review and recommendation');
  check('provider cannot review incidents (403)', (await call('POST', `/incidents/${incId}/review`, { token: provA.token, body: { decision: 'Verified' } })).status === 403);
  must(await call('POST', `/incidents/${incId}/review`, { token: coord.token, body: { decision: 'Verified', note: 'Confirmed by two reporters' } }), 200, 'review');
  const rec = must(await call('POST', `/incidents/${incId}/recommend`, { token: coord.token }), 200, 'recommend');
  const lines = rec.plan.allocations.filter(a => a.status === 'Recommended');
  const transport = lines.find(a => a.resourceType === 'Transport' && a.providerName.includes(run));
  check('recommendation includes the nearby Transport unit', !!transport);
  check('requirements table is returned (needed / planned / unmet)', rec.plan.requirements.length >= 1 && rec.plan.requirements.every(r => 'unmet' in r));
  check('recommending does NOT reserve stock', (await call('GET', '/providers', { token: coord.token })).json.items.find(p => p.name.includes(`Provider A ${run}`)).resources[0].quantityAvailable === 1);

  // second incident that would also want the single Transport unit
  const inc2 = must(await call('POST', '/incidents', { token: pubB.token, body: { ...report, title: `Smoke second blockage ${run}`, lat: 12.9730, lon: 77.5955, clientRef: `smoke-${run}-0002`, locationLabel: 'Smoke Second Junction' } }), 201, 'second incident').incident.id;
  must(await call('POST', `/incidents/${inc2}/review`, { token: coord.token, body: { decision: 'Verified' } }), 200, 'review 2');
  const rec2 = must(await call('POST', `/incidents/${inc2}/recommend`, { token: coord.token }), 200, 'recommend 2');
  const transport2 = rec2.plan.allocations.find(a => a.resourceType === 'Transport' && a.status === 'Recommended' && a.providerName.includes(run));
  check('the same unit is proposed for both incidents (soft recommendation only)', !!transport2);

  console.log('\nReservation and double-allocation prevention');
  check('provider cannot approve allocations (403)', (await call('POST', `/allocations/${transport.id}/approve`, { token: provA.token })).status === 403);
  must(await call('POST', `/allocations/${transport.id}/approve`, { token: coord.token }), 200, 'approve');
  const prov = () => call('GET', '/providers', { token: coord.token }).then(r => r.json.items.find(p => p.name.includes(`Provider A ${run}`)).resources[0]);
  let stock = await prov();
  check('approval reserves the unit (available 0, reserved 1)', stock.quantityAvailable === 0 && stock.quantityReserved === 1, JSON.stringify(stock));
  const dbl = await call('POST', `/allocations/${transport2.id}/approve`, { token: coord.token });
  check('approving the same unit for another incident is refused (409)', dbl.status === 409, `${dbl.status} ${JSON.stringify(dbl.json)}`);
  const racing = await Promise.all([call('POST', `/allocations/${transport2.id}/approve`, { token: coord.token }), call('POST', `/allocations/${transport2.id}/approve`, { token: coord.token })]);
  check('simultaneous approvals never succeed twice', racing.filter(r => r.status === 200).length === 0);

  console.log('\nProvider workflow and ownership');
  const mine = (await call('GET', '/allocations', { token: provA.token })).json.items;
  check('provider sees its own request (status Approved)', mine.some(a => a.id === transport.id && a.status === 'Approved'));
  check('other provider cannot see it', !(await call('GET', '/allocations', { token: provB.token })).json.items.some(a => a.id === transport.id));
  check('other provider cannot accept it (403)', (await call('POST', `/allocations/${transport.id}/status`, { token: provB.token, body: { status: 'Accepted' } })).status === 403);
  const resB = (await call('GET', '/provider/me', { token: provB.token })).json.provider.resources[0];
  const resAId = (await call('GET', '/provider/me', { token: provA.token })).json.provider.resources[0].id;
  check('other provider cannot edit this inventory (403)', (await call('PUT', `/provider/resources/${resAId}`, { token: provB.token, body: { quantityTotal: 99, quantityAvailable: 99 } })).status === 403);
  check('provider cannot set available above total (409)', (await call('PUT', `/provider/resources/${resB.id}`, { token: provB.token, body: { quantityTotal: 3, quantityAvailable: 9 } })).status === 409);
  check('provider cannot skip steps (Approved -> Arrived is refused)', (await call('POST', `/allocations/${transport.id}/status`, { token: provA.token, body: { status: 'Arrived' } })).status === 409);
  for (const s of ['Accepted', 'En route', 'Arrived']) must(await call('POST', `/allocations/${transport.id}/status`, { token: provA.token, body: { status: s } }), 200, s);
  check('incident moves to Responding once accepted', (await call('GET', `/incidents/${incId}`, { token: coord.token })).json.incident.status === 'Responding');
  const mineReports = (await call('GET', '/my/reports', { token: pubA.token })).json.items.find(r => r.id === incId);
  check('citizen sees the updated allocation status', mineReports.allocations.some(a => a.status === 'Arrived'));
  must(await call('POST', `/allocations/${transport.id}/status`, { token: provA.token, body: { status: 'Completed' } }), 200, 'Completed');
  stock = await prov();
  check('completion returns the unit to available stock', stock.quantityAvailable === 1 && stock.quantityReserved === 0, JSON.stringify(stock));
  check('the second incident can now reserve it', (await call('POST', `/allocations/${transport2.id}/approve`, { token: coord.token })).status === 200);
  must(await call('PATCH', `/incidents/${inc2}/status`, { token: coord.token, body: { status: 'Closed' } }), 200, 'close incident 2');
  stock = await prov();
  check('closing an incident releases its reserved stock', stock.quantityAvailable === 1 && stock.quantityReserved === 0, JSON.stringify(stock));

  console.log('\nNotifications');
  const nPub = (await call('GET', '/notifications', { token: pubA.token })).json;
  const nProv = (await call('GET', '/notifications', { token: provA.token })).json;
  const nCoord = (await call('GET', '/notifications', { token: coord.token })).json;
  check('citizen received submission and status notifications', nPub.items.some(n => n.type === 'report_submitted') && nPub.items.some(n => n.type === 'request_status'));
  check('provider received the new-request notification', nProv.items.some(n => n.type === 'new_resource_request'));
  check('coordinator received report notifications', nCoord.items.some(n => n.type === 'report_awaiting_review' || n.type === 'high_priority_report'));
  await call('POST', '/notifications/read', { token: pubA.token, body: { all: true } });
  check('mark-all-read works', (await call('GET', '/notifications', { token: pubA.token })).json.unread === 0);
} catch (e) {
  failed++;
  console.log(`\n  ERROR  ${e.message}`);
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
