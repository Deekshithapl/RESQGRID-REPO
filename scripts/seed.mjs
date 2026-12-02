// Creates demo accounts and providers so you can try every role immediately. Safe to run repeatedly.
import pg from 'pg';
import bcrypt from 'bcryptjs';
import 'dotenv/config';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is missing. Copy .env.example to .env first.');
const password = process.env.SEED_PASSWORD || 'Resqgrid-demo-1';
const client = new pg.Client({ connectionString: url });
await client.connect();
const hash = await bcrypt.hash(password, 12);

async function user(name, email, role, providerId = null) {
  await client.query(
    `INSERT INTO users (name,email,password_hash,role,account_status,provider_id) VALUES ($1,$2,$3,$4,'active',$5) ON CONFLICT (email) DO NOTHING`,
    [name, email, hash, role, providerId]);
}
async function provider(name, type, lat, lon, resources) {
  const existing = await client.query(`SELECT id FROM providers WHERE name=$1`, [name]);
  let id = existing.rows[0]?.id;
  if (!id) {
    id = (await client.query(`INSERT INTO providers (name,provider_type,lat,lon,verified,source_mode,verified_at) VALUES ($1,$2,$3,$4,TRUE,'PROVIDER_REPORTED',NOW()) RETURNING id`, [name, type, lat, lon])).rows[0].id;
    for (const [rt, total, avail] of resources) {
      await client.query(`INSERT INTO resources (provider_id,resource_type,quantity_total,quantity_available,status,last_verified_at) VALUES ($1,$2,$3,$4,$5,NOW())`,
        [id, rt, total, avail, avail === 0 ? 'Unavailable' : avail < total ? 'Partially available' : 'Available']);
    }
  }
  return id;
}

await user('Demo Coordinator', 'coordinator@resqgrid.test', 'coordinator');
await user('Demo Citizen', 'citizen@resqgrid.test', 'public');
await user('Second Citizen', 'citizen2@resqgrid.test', 'public');

const hospital = await provider('City Care Hospital', 'Hospital', 12.9718, 77.6012, [['Ambulance', 5, 2], ['Medical team', 8, 4]]);
const shelter = await provider('Community Relief Shelter', 'Shelter', 12.9611, 77.6387, [['Shelter beds', 100, 38], ['Food kits', 120, 55]]);
const rescue = await provider('Rapid Response Volunteers', 'Rescue team', 12.9892, 77.5704, [['Rescue team', 4, 2], ['Water kits', 90, 42]]);
await user('City Care Hospital', 'hospital@resqgrid.test', 'provider', hospital);
await user('Community Relief Shelter', 'shelter@resqgrid.test', 'provider', shelter);
await user('Rapid Response Volunteers', 'rescue@resqgrid.test', 'provider', rescue);

console.log(`Seed complete. All demo accounts use the password: ${password}`);
console.log('  coordinator@resqgrid.test  (Coordinator)');
console.log('  citizen@resqgrid.test, citizen2@resqgrid.test  (Public)');
console.log('  hospital@resqgrid.test, shelter@resqgrid.test, rescue@resqgrid.test  (Providers)');
console.log('Change or delete these accounts before any real use.');
await client.end();
