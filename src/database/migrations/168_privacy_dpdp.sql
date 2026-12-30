-- 168_privacy_dpdp.sql
-- Digital Personal Data Protection Act: consent history, rights requests, nominee,
-- breach register, locked retention archive, and the extra columns account
-- deletion needs. Additive and safe to run again.

CREATE TABLE IF NOT EXISTS user_consents (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              BIGSERIAL,
  user_id          UUID NOT NULL REFERENCES users(id),
  purpose          VARCHAR(20) NOT NULL CHECK (purpose IN ('SERVICE','MARKETING','LOCATION')),
  granted          BOOLEAN NOT NULL,
  notice_version   VARCHAR(30) NOT NULL,
  lang             VARCHAR(10) NOT NULL,
  audience         VARCHAR(10) NOT NULL,
  adult_confirmed  BOOLEAN NOT NULL DEFAULT false,
  at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip               VARCHAR(64),
  user_agent       VARCHAR(400)
);
CREATE INDEX IF NOT EXISTS idx_user_consents_latest ON user_consents (user_id, purpose, seq DESC);

CREATE TABLE IF NOT EXISTS privacy_requests (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id),
  reference     VARCHAR(30) NOT NULL UNIQUE,
  type          VARCHAR(20) NOT NULL CHECK (type IN ('CORRECTION','GRIEVANCE','ACCESS','OTHER')),
  status        VARCHAR(12) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED','REJECTED')),
  message       TEXT NOT NULL,
  response      TEXT,
  responded_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  responded_at  TIMESTAMPTZ,
  due_at        TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_user ON privacy_requests (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_open ON privacy_requests (status, due_at);

CREATE TABLE IF NOT EXISTS privacy_nominees (
  user_id     UUID PRIMARY KEY REFERENCES users(id),
  name        VARCHAR(120) NOT NULL,
  phone       VARCHAR(20) NOT NULL,
  relation    VARCHAR(60) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS data_breaches (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title              VARCHAR(200) NOT NULL,
  description        TEXT NOT NULL,
  detected_at        TIMESTAMPTZ NOT NULL,
  report_due_at      TIMESTAMPTZ NOT NULL,
  affected_scope     TEXT,
  status             VARCHAR(15) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','INVESTIGATING','REPORTED','CLOSED')),
  board_informed_at  TIMESTAMPTZ,
  board_report_at    TIMESTAMPTZ,
  users_informed_at  TIMESTAMPTZ,
  notes              TEXT,
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Records the law requires us to keep after an account is erased. The payload is
-- encrypted by the application; no API reads this table.
CREATE TABLE IF NOT EXISTS retained_records (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_ref      UUID NOT NULL,
  record_type   VARCHAR(30) NOT NULL,
  source_id     UUID,
  payload_enc   TEXT NOT NULL,
  retain_until  TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_retained_records_until ON retained_records (retain_until);
CREATE INDEX IF NOT EXISTS idx_retained_records_user ON retained_records (user_ref);

ALTER TABLE account_deletion_requests ADD COLUMN IF NOT EXISTS source VARCHAR(12) NOT NULL DEFAULT 'LEGACY';
ALTER TABLE account_deletion_requests ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE account_deletion_requests ADD COLUMN IF NOT EXISTS cancelled_by UUID;
-- What scheduling changed, so that cancelling puts it back.
ALTER TABLE account_deletion_requests ADD COLUMN IF NOT EXISTS restore_state JSONB;
-- Files still to be removed from storage after the erasure committed.
ALTER TABLE account_deletion_requests ADD COLUMN IF NOT EXISTS pending_files JSONB;
