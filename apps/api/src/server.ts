import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import 'dotenv/config';
import { authenticate, jwtSecret } from './auth.js';
import { pool } from './db.js';
import { errorHandler } from './http.js';
import { allocationsRouter } from './routes/allocations.js';
import { authRouter } from './routes/auth.js';
import { incidentsRouter } from './routes/incidents.js';
import { miscRouter } from './routes/misc.js';
import { notificationsRouter } from './routes/notifications.js';
import { providersRouter } from './routes/providers.js';

jwtSecret();   // fail fast in production if JWT_SECRET is missing

const app = express();
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
app.disable('x-powered-by');
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
const origins = (process.env.WEB_ORIGIN || 'http://localhost:5173,http://localhost:4173').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: origins, allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use(express.json({ limit: '1mb' }));
const port = Number(process.env.PORT || 4000);

app.get('/api/health', async (_req, res) => {
  let database = 'unavailable';
  try { await pool.query('SELECT 1'); database = 'connected'; } catch { /* reported below */ }
  res.json({ status: 'ok', service: 'RESQGRID API', version: '2.0.0', database, timestamp: new Date().toISOString() });
});

app.use('/api/auth', authRouter);                  // register / login are public; /me etc. authenticate themselves
app.use('/api', authenticate);                     // everything below needs a valid, active account
app.use('/api', miscRouter, incidentsRouter, allocationsRouter, providersRouter, notificationsRouter);
app.use('/api', (_req, res) => { res.status(404).json({ error: 'Not found.' }); });
app.use(errorHandler);

app.listen(port, () => console.log(`RESQGRID API running at http://localhost:${port}`));
