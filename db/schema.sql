CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  incident_type TEXT NOT NULL CHECK (incident_type IN ('Flood','Fire','Medical','Building collapse','Road blockage','Earthquake','Other')),
  status TEXT NOT NULL DEFAULT 'Reported' CHECK (status IN ('Reported','Under review','Verified','Allocated','Responding','Resolved','Closed')),
  urgency INTEGER NOT NULL DEFAULT 5 CHECK (urgency BETWEEN 1 AND 10),
  people_affected INTEGER NOT NULL DEFAULT 1 CHECK (people_affected >= 0),
  location_label TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lon DOUBLE PRECISION NOT NULL,
  source_mode TEXT NOT NULL DEFAULT 'SIMULATION' CHECK (source_mode IN ('LIVE_FEED','PROVIDER_REPORTED','USER_REPORTED','SIMULATION')),
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  geom GEOGRAPHY(POINT,4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(lon,lat),4326)::geography) STORED
);
CREATE INDEX IF NOT EXISTS incidents_geom_idx ON incidents USING GIST (geom);
CREATE INDEX IF NOT EXISTS incidents_status_idx ON incidents(status);
CREATE INDEX IF NOT EXISTS incidents_created_idx ON incidents(created_at DESC);

CREATE TABLE IF NOT EXISTS providers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('Hospital','Shelter','NGO','Rescue team','Food and water','Ambulance','Other')),
  contact_name TEXT,
  contact_phone TEXT,
  lat DOUBLE PRECISION NOT NULL,
  lon DOUBLE PRECISION NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  source_mode TEXT NOT NULL DEFAULT 'SIMULATION',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  geom GEOGRAPHY(POINT,4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(lon,lat),4326)::geography) STORED
);
CREATE INDEX IF NOT EXISTS providers_geom_idx ON providers USING GIST (geom);

-- Authentication and account management
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('provider','coordinator')),
  account_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (account_status IN ('pending','active','disabled')),
  provider_id UUID UNIQUE REFERENCES providers(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS users_role_idx ON users(role);
CREATE INDEX IF NOT EXISTS users_status_idx ON users(account_status);

CREATE TABLE IF NOT EXISTS resources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id UUID NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('Ambulance','Medical team','Shelter beds','Food kits','Water kits','Rescue team','Transport','Other')),
  quantity_total INTEGER NOT NULL DEFAULT 0 CHECK (quantity_total >= 0),
  quantity_available INTEGER NOT NULL DEFAULT 0 CHECK (quantity_available >= 0 AND quantity_available <= quantity_total),
  status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available','Partially available','Unavailable')),
  last_verified_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id),
  resource_id UUID NOT NULL REFERENCES resources(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL DEFAULT 'Recommended' CHECK (status IN ('Recommended','Approved','Rejected','Assigned','Accepted','En route','Arrived','Completed','Cancelled')),
  score NUMERIC(6,2),
  rationale JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL,
  agent_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  input_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =====================================================================
-- RESQGRID v2 migrations (idempotent: safe to run on a fresh or existing DB)
-- =====================================================================

-- ---- Users / roles ---------------------------------------------------
DO $$ BEGIN
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('public','provider','coordinator'));
END $$;
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

ALTER TABLE providers ADD COLUMN IF NOT EXISTS verified_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE providers ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;

-- ---- Incidents -------------------------------------------------------
DO $$ BEGIN
  ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_status_check;
  ALTER TABLE incidents ADD CONSTRAINT incidents_status_check
    CHECK (status IN ('Reported','Under review','Verified','Allocated','Responding','Resolved','Closed','Rejected'));
END $$;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reporter_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS client_ref TEXT;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'Unverified'
  CHECK (verification_status IN ('Unverified','Under review','Verified','Rejected'));
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority_score INTEGER;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority_level TEXT CHECK (priority_level IN ('Critical','High','Moderate','Low'));
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority_override TEXT CHECK (priority_override IN ('Critical','High','Moderate','Low'));
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS confidence INTEGER;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS confidence_label TEXT;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority_factors JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS confidence_reasons JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS missing_info JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS ai_summary JSONB;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS ai_mode TEXT;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS weather JSONB;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS weather_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS assessed_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'Needs review'
  CHECK (review_status IN ('Needs review','Reviewed'));
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS review_note TEXT;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS people_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS possible_duplicate_of UUID REFERENCES incidents(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS incidents_client_ref_uidx ON incidents(reporter_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS incidents_reporter_idx ON incidents(reporter_id);
CREATE INDEX IF NOT EXISTS incidents_priority_idx ON incidents(priority_score DESC NULLS LAST);

-- Resource requirements for an incident (estimate first, coordinator-confirmed later)
CREATE TABLE IF NOT EXISTS incident_needs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('Ambulance','Medical team','Shelter beds','Food kits','Water kits','Rescue team','Transport','Other')),
  quantity_needed INTEGER NOT NULL CHECK (quantity_needed > 0),
  source TEXT NOT NULL DEFAULT 'ESTIMATE' CHECK (source IN ('ESTIMATE','COORDINATOR')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (incident_id, resource_type)
);

-- Community verification
CREATE TABLE IF NOT EXISTS incident_observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('confirm','independent_observation','wrong_location','update')),
  note TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION,
  lon DOUBLE PRECISION,
  distance_km NUMERIC(8,2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS incident_observations_once_uidx
  ON incident_observations(incident_id, user_id, kind) WHERE kind <> 'update';
CREATE INDEX IF NOT EXISTS incident_observations_incident_idx ON incident_observations(incident_id, created_at);

CREATE TABLE IF NOT EXISTS incident_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
  size_bytes INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS incident_evidence_incident_idx ON incident_evidence(incident_id);

CREATE TABLE IF NOT EXISTS verification_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT NOT NULL DEFAULT 'system',
  event TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS verification_events_incident_idx ON verification_events(incident_id, created_at);

-- History of every (re)assessment so priority changes can be audited
CREATE TABLE IF NOT EXISTS incident_assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  score INTEGER NOT NULL,
  level TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  factors JSONB NOT NULL DEFAULT '[]'::jsonb,
  missing_info JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS incident_assessments_incident_idx ON incident_assessments(incident_id, created_at DESC);

-- ---- Inventory -------------------------------------------------------
-- quantity_available = free units that can still be reserved
-- quantity_reserved  = units held by approved / in-progress allocations
ALTER TABLE resources ADD COLUMN IF NOT EXISTS quantity_reserved INTEGER NOT NULL DEFAULT 0 CHECK (quantity_reserved >= 0);
DO $$ BEGIN
  ALTER TABLE resources DROP CONSTRAINT IF EXISTS resources_reserved_check;
  ALTER TABLE resources ADD CONSTRAINT resources_reserved_check CHECK (quantity_available + quantity_reserved <= quantity_total);
END $$;
DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS resources_provider_type_uidx ON resources(provider_id, resource_type);
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'Duplicate (provider, resource_type) rows exist; unique index skipped. Merge duplicates to enable it.';
END $$;

CREATE TABLE IF NOT EXISTS resource_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id UUID NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  allocation_id UUID,
  reason TEXT NOT NULL,
  available_before INTEGER NOT NULL,
  available_after INTEGER NOT NULL,
  reserved_before INTEGER NOT NULL,
  reserved_after INTEGER NOT NULL,
  total_after INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS resource_events_resource_idx ON resource_events(resource_id, created_at DESC);

-- ---- Allocations -----------------------------------------------------
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS provider_id UUID REFERENCES providers(id) ON DELETE SET NULL;
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS reserved BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS approved_by_user UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE allocations ADD COLUMN IF NOT EXISTS decline_reason TEXT;
UPDATE allocations a SET provider_id = r.provider_id FROM resources r WHERE r.id = a.resource_id AND a.provider_id IS NULL;
CREATE INDEX IF NOT EXISTS allocations_incident_idx ON allocations(incident_id);
CREATE INDEX IF NOT EXISTS allocations_provider_idx ON allocations(provider_id, status);
-- Prevents the same resource being proposed/held twice for the same incident
CREATE UNIQUE INDEX IF NOT EXISTS allocations_active_uidx ON allocations(incident_id, resource_id)
  WHERE status IN ('Recommended','Approved','Assigned','Accepted','En route','Arrived');

-- ---- Notifications & announcements -----------------------------------
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  incident_id UUID REFERENCES incidents(id) ON DELETE CASCADE,
  allocation_id UUID REFERENCES allocations(id) ON DELETE CASCADE,
  dedupe_key TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_uidx ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  area_label TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION,
  lon DOUBLE PRECISION,
  radius_km NUMERIC(7,2),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS announcements_created_idx ON announcements(created_at DESC);
