/** "LLMe" in ASCII. Tells our files from the databases of other programs. */
export const APPLICATION_ID = 0x4c4c4d65;

/** One entry for each schema version. An entry that was released is never changed; a change of the schema is a new entry. */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE pricing_snapshots (
  id INTEGER PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,           -- same prices, same row
  json TEXT NOT NULL,                    -- prices, peak windows and holidays as used
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  suite_name TEXT NOT NULL,
  suite_hash TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_json TEXT NOT NULL,             -- redacted
  graders_json TEXT NOT NULL,            -- with the judge's model and parameters
  graders_hash TEXT NOT NULL,            -- the CI gate needs equal hashes
  label TEXT,
  k INTEGER NOT NULL,
  case_count INTEGER NOT NULL,
  max_cost_nusd INTEGER,
  baseline_run_id INTEGER REFERENCES runs(id),
  pricing_snapshot_id INTEGER NOT NULL REFERENCES pricing_snapshots(id),
  status TEXT NOT NULL,                  -- running | completed | incomplete
  stop_reason TEXT,                      -- budget | peak | ungraded | interrupted | crashed
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE TABLE cases (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  case_id TEXT NOT NULL,
  case_hash TEXT NOT NULL,               -- input and expected; compare pairs only equal hashes
  tags_json TEXT NOT NULL,
  input_json TEXT NOT NULL,
  expected_json TEXT NOT NULL,
  PRIMARY KEY (run_id, case_id)
) STRICT;

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  case_id TEXT NOT NULL,
  attempt_index INTEGER NOT NULL,        -- 0 .. k-1
  status TEXT NOT NULL,                  -- ok | error | ungraded
  error_code TEXT,
  error_message TEXT,
  passed INTEGER,                        -- null if ungraded
  request_json TEXT NOT NULL,            -- what was sent, redacted
  output_text TEXT,
  output_files_json TEXT,
  latency_ms REAL,
  response_cache_hit INTEGER NOT NULL,
  prompt_tokens INTEGER,
  prompt_cache_hit_tokens INTEGER,
  completion_tokens INTEGER,
  reasoning_tokens INTEGER,
  cost_nusd INTEGER,                     -- this answer at peak price; null without a price
  spent_nusd INTEGER,                    -- what this run paid, with retries; 0 for a cache hit
  is_peak INTEGER,                       -- null without a price, and for a cache hit
  response_model TEXT,
  system_fingerprint TEXT,
  finish_reason TEXT,
  started_at TEXT NOT NULL,
  UNIQUE (run_id, case_id, attempt_index),
  FOREIGN KEY (run_id, case_id) REFERENCES cases(run_id, case_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE grades (
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  grader_index INTEGER NOT NULL,
  type TEXT NOT NULL,
  passed INTEGER,
  score REAL,
  details_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, grader_index)
) STRICT;

CREATE TABLE judge_calls (
  id INTEGER PRIMARY KEY,
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  grader_index INTEGER NOT NULL,
  call_order TEXT NOT NULL,              -- single | AB | BA
  status TEXT NOT NULL,                  -- ok | error
  error_code TEXT,
  error_message TEXT,
  request_json TEXT NOT NULL,
  response_text TEXT,
  verdict TEXT,                          -- as given for this order
  response_cache_hit INTEGER NOT NULL,
  prompt_tokens INTEGER,
  prompt_cache_hit_tokens INTEGER,
  completion_tokens INTEGER,
  reasoning_tokens INTEGER,
  cost_nusd INTEGER,
  spent_nusd INTEGER,
  is_peak INTEGER,
  response_model TEXT,
  system_fingerprint TEXT,
  UNIQUE (attempt_id, grader_index, call_order)
) STRICT;

CREATE TABLE response_cache (
  key TEXT PRIMARY KEY,
  output_json TEXT NOT NULL,             -- redacted TargetOutput
  cost_nusd INTEGER,
  created_at TEXT NOT NULL
) STRICT;
`,
];
