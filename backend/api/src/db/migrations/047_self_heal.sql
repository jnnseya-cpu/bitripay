-- The platform's register of its own defects.
--
-- Guardian already detects ledger invariant violations and can halt the platform, but a finding there raises an
-- alert and nothing else: there is no record of whether anybody dealt with it, no deduplication when the same
-- fault is seen every hour, and no trace of what was repaired. This is that register.
--
-- Two design rules are load-bearing:
--
--  * An issue is keyed by a **fingerprint**, so the same fault seen every hour bumps an occurrence count instead of
--    filling the table with copies. An administrator sees one row that says "seen 94 times since Tuesday".
--  * History is **append-only**. Every state change writes a row to platform_issue_events and nothing in it is ever
--    updated or deleted, so "nothing silently changes or drops" is a property of the schema rather than a habit.
CREATE TABLE IF NOT EXISTS platform_issues (
  id TEXT PRIMARY KEY,
  -- Stable across runs for the same underlying fault: detector plus the thing it is about.
  fingerprint TEXT NOT NULL,
  detector TEXT NOT NULL,
  area TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  -- What was seen, so a reader does not have to take the title's word for it.
  evidence TEXT NOT NULL DEFAULT '{}',
  -- open: still detected. auto_fixed: a fixer ran and the next sweep must confirm it. resolved: a detector that
  -- ran did not find it. accepted: a person decided not to fix it, with a reason.
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'auto_fixed', 'resolved', 'accepted')),
  occurrences INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  -- Set when a fixer ran. fixed_by is 'auto' or an administrator id; a fix is never anonymous.
  fixed_at TEXT,
  fixed_by TEXT,
  fix_detail TEXT,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution TEXT,
  created_at TEXT NOT NULL
);
-- One open issue per fault. A resolved one stays for the record, so the index is partial.
CREATE UNIQUE INDEX IF NOT EXISTS platform_issues_open ON platform_issues (fingerprint) WHERE status IN ('open', 'auto_fixed');
CREATE INDEX IF NOT EXISTS platform_issues_triage ON platform_issues (status, severity, last_seen_at);
CREATE INDEX IF NOT EXISTS platform_issues_detector ON platform_issues (detector, last_seen_at);

-- Append-only. Nothing updates or deletes a row here.
CREATE TABLE IF NOT EXISTS platform_issue_events (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL REFERENCES platform_issues(id),
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_issue_events_issue ON platform_issue_events (issue_id, created_at);

-- One row per sweep, so "no issues found" can be told apart from "nothing ran".
--
-- That distinction is the whole reason this table exists. A detector that threw, or was never reached, produces no
-- findings — which looks exactly like a clean platform. Recording which detectors actually completed means an
-- issue is only ever closed by a detector that ran, and a detector that stopped running is itself visible.
CREATE TABLE IF NOT EXISTS platform_sweeps (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  detectors_run TEXT NOT NULL DEFAULT '[]',
  detectors_failed TEXT NOT NULL DEFAULT '[]',
  found INTEGER NOT NULL DEFAULT 0,
  fixed INTEGER NOT NULL DEFAULT 0,
  resolved INTEGER NOT NULL DEFAULT 0,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_sweeps_recent ON platform_sweeps (created_at);
