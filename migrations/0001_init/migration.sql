CREATE TABLE IF NOT EXISTS backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  deployment_id UUID NOT NULL,
  volume_name TEXT NOT NULL,
  pvc_name TEXT NOT NULL,
  namespace TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'backup',
  status TEXT NOT NULL DEFAULT 'running',
  s3_key TEXT NOT NULL,
  size_bytes BIGINT,
  job_name TEXT,
  error TEXT,
  triggered_by TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_backup_runs_org ON backup_runs (organization_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_runs_dep ON backup_runs (deployment_id, started_at DESC);

CREATE TABLE IF NOT EXISTS backup_schedules (
  deployment_id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  interval_hours INTEGER NOT NULL DEFAULT 24,
  keep_last INTEGER NOT NULL DEFAULT 7,
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
