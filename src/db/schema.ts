export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  balance INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  dm_status TEXT NOT NULL DEFAULT 'unknown' CHECK(dm_status IN ('unknown', 'enabled', 'disabled')),
  nickname_opt_out INTEGER NOT NULL DEFAULT 0 CHECK(nickname_opt_out IN (0, 1)),
  locked_out_until INTEGER,
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
  archived_at INTEGER,
  joined_season_id INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('favor', 'bounty')),
  is_private INTEGER NOT NULL DEFAULT 0 CHECK(is_private IN (0, 1)),
  requestor_id TEXT NOT NULL,
  acceptor_id TEXT,
  amount INTEGER NOT NULL CHECK(amount > 0),
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'pending',
    'accepted',
    'started',
    'completion_pending',
    'flake_pending',
    'disputed',
    'completed',
    'auto_completed',
    'resolved_completed',
    'flaked',
    'resolved_flaked',
    'declined',
    'expired',
    'cancelled',
    'cancelled_prestart',
    'expired_nostart',
    'cancelled_after_start',
    'void'
  )),
  requestor_confirmed_start INTEGER NOT NULL DEFAULT 0 CHECK(requestor_confirmed_start IN (0, 1)),
  acceptor_confirmed_start INTEGER NOT NULL DEFAULT 0 CHECK(acceptor_confirmed_start IN (0, 1)),
  channel_id TEXT,
  message_id TEXT,
  dm_message_id TEXT,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  started_at INTEGER,
  action_at INTEGER,
  expires_at INTEGER,
  resolved_at INTEGER,
  FOREIGN KEY (requestor_id) REFERENCES users(user_id),
  FOREIGN KEY (acceptor_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_trades_status_expires ON trades(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_trades_requestor_status ON trades(requestor_id, status);
CREATE INDEX IF NOT EXISTS idx_trades_acceptor_status ON trades(acceptor_id, status);
CREATE INDEX IF NOT EXISTS idx_trades_season_status ON trades(season_id, status);

CREATE TABLE IF NOT EXISTS wagers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  creator_id TEXT NOT NULL,
  opponent_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'posted',
    'active',
    'winner_reported',
    'disputed',
    'completed',
    'auto_completed',
    'resolved_completed',
    'declined',
    'cancelled',
    'expired',
    'void'
  )),
  reported_winner_id TEXT,
  reported_by_id TEXT,
  winner_id TEXT,
  channel_id TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL,
  accepted_at INTEGER,
  reported_at INTEGER,
  expires_at INTEGER,
  resolved_at INTEGER,
  FOREIGN KEY (creator_id) REFERENCES users(user_id),
  FOREIGN KEY (opponent_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_wagers_status_expires ON wagers(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_wagers_season_status ON wagers(season_id, status);

CREATE TABLE IF NOT EXISTS votes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  vote_type TEXT NOT NULL CHECK(vote_type IN ('bonus', 'trade_dispute', 'wager_dispute')),
  ref_id INTEGER,
  proposer_id TEXT NOT NULL,
  beneficiary_id TEXT,
  reason TEXT,
  excluded_user_ids TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'passed', 'failed', 'skipped_cap', 'void')),
  outcome TEXT,
  channel_id TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY (proposer_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_votes_status_expires ON votes(status, expires_at);

CREATE TABLE IF NOT EXISTS vote_ballots (
  vote_id INTEGER NOT NULL,
  voter_id TEXT NOT NULL,
  choice TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vote_id, voter_id),
  FOREIGN KEY (vote_id) REFERENCES votes(id)
);

CREATE TABLE IF NOT EXISTS ledger_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN (
    'join_grant',
    'trade_transfer_out',
    'trade_transfer_in',
    'flake_fine_out',
    'flake_fine_in',
    'wager_transfer_out',
    'wager_transfer_in',
    'bonus_mint',
    'perk_burn',
    'season_reset',
    'leave_debt_forgiven',
    'leave_balance_removed'
  )),
  ref_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  month_key TEXT NOT NULL,
  week_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger_events(user_id);
CREATE INDEX IF NOT EXISTS idx_ledger_bonus_month ON ledger_events(user_id, event_type, month_key);
CREATE INDEX IF NOT EXISTS idx_ledger_season ON ledger_events(season_id, event_type);

CREATE TRIGGER IF NOT EXISTS prevent_ledger_update
BEFORE UPDATE ON ledger_events
BEGIN
  SELECT RAISE(ABORT, 'ledger_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS prevent_ledger_delete
BEFORE DELETE ON ledger_events
BEGIN
  SELECT RAISE(ABORT, 'ledger_events is append-only');
END;

CREATE TABLE IF NOT EXISTS season_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  final_balance INTEGER NOT NULL,
  favors_completed_raw INTEGER NOT NULL,
  favors_completed_capped INTEGER NOT NULL,
  unique_requestors INTEGER NOT NULL,
  tokens_burned INTEGER NOT NULL,
  wagers_won INTEGER NOT NULL,
  is_favors_winner INTEGER NOT NULL DEFAULT 0 CHECK(is_favors_winner IN (0, 1)),
  is_burn_winner INTEGER NOT NULL DEFAULT 0 CHECK(is_burn_winner IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE (season_id, user_id)
);

CREATE TABLE IF NOT EXISTS perks_used (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  perk_name TEXT NOT NULL,
  cost INTEGER NOT NULL CHECK(cost > 0),
  target_user_id TEXT,
  previous_nickname TEXT,
  new_nickname TEXT,
  revert_at INTEGER,
  reverted_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_perks_user_name_time ON perks_used(user_id, perk_name, created_at);
CREATE INDEX IF NOT EXISTS idx_perks_revert ON perks_used(revert_at, reverted_at);
CREATE INDEX IF NOT EXISTS idx_perks_season ON perks_used(season_id, user_id);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK(target_type IN ('trade', 'wager')),
  target_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('completion_confirm', 'flake_response', 'wager_confirm')),
  due_at INTEGER NOT NULL,
  sent_at INTEGER,
  cancelled_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (target_type, target_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(due_at, sent_at, cancelled_at);

CREATE TABLE IF NOT EXISTS daily_balance_snapshots (
  snapshot_date TEXT NOT NULL,
  season_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  balance INTEGER NOT NULL,
  locked INTEGER NOT NULL,
  archived INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (snapshot_date, user_id)
);

CREATE TABLE IF NOT EXISTS daily_telemetry_snapshots (
  snapshot_date TEXT PRIMARY KEY,
  season_id INTEGER NOT NULL,
  trade_counts_json TEXT NOT NULL,
  wager_counts_json TEXT NOT NULL,
  perk_burns_total INTEGER NOT NULL,
  bonus_mints_total INTEGER NOT NULL,
  avg_time_to_accept_ms INTEGER,
  dispute_rate REAL NOT NULL,
  created_at INTEGER NOT NULL
);
`;
