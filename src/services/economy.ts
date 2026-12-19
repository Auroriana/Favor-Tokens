import { ECONOMY, EconomyConfig } from '../config.js';
import { DB, getCurrentSeasonId } from '../db/database.js';
import { Clock, getManilaMonthKey, getManilaWeekKey, systemClock } from '../time.js';

export type LedgerEventType =
  | 'join_grant'
  | 'trade_transfer_out'
  | 'trade_transfer_in'
  | 'flake_fine_out'
  | 'flake_fine_in'
  | 'wager_transfer_out'
  | 'wager_transfer_in'
  | 'bonus_mint'
  | 'perk_burn'
  | 'season_reset'
  | 'leave_debt_forgiven'
  | 'leave_balance_removed';

export interface UserRow {
  user_id: string;
  balance: number;
  locked: number;
  dm_status: 'unknown' | 'enabled' | 'disabled';
  nickname_opt_out: number;
  locked_out_until: number | null;
  archived: number;
  archived_at: number | null;
  joined_season_id: number;
  created_at: number;
  updated_at: number;
}

export interface ConsistencyIssue {
  userId: string;
  kind: 'balance_mismatch' | 'locked_mismatch' | 'below_debt_floor';
  expected: number;
  actual: number;
}

export interface ConsistencyReport {
  ok: boolean;
  checkedUsers: number;
  issues: ConsistencyIssue[];
}

export interface FlakePenaltyResult {
  outcome: 'fine' | 'lockout';
  fineAmount: number;
  lockedOutUntil: number | null;
}

export interface BonusEligibility {
  eligible: boolean;
  reason?: 'archived' | 'soft_cap' | 'monthly_cap';
  currentBalance: number;
  monthlyCount: number;
}

export class EconomyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'EconomyError';
    this.code = code;
  }
}

export function getAvailableBalance(user: Pick<UserRow, 'balance' | 'locked'>): number {
  return user.balance - user.locked;
}

export function isLockedOut(user: Pick<UserRow, 'locked_out_until'>, now: number): boolean {
  return user.locked_out_until !== null && user.locked_out_until > now;
}

export class EconomyService {
  private readonly db: DB;
  private readonly clock: Clock;
  private readonly cfg: EconomyConfig;

  constructor(db: DB, clock: Clock = systemClock, cfg: EconomyConfig = ECONOMY) {
    this.db = db;
    this.clock = clock;
    this.cfg = cfg;
  }

  getUser(userId: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as
      | UserRow
      | undefined;
  }

  /**
   * Ensures a user exists and is active. Mints JOIN_GRANT on first appearance.
   * Must be called inside a transaction when composed with other mutations,
   * or safely standalone (runs its own transaction if not already in one).
   */
  ensureUser(userId: string): UserRow {
    if (this.db.inTransaction) {
      return this.ensureUserInTx(userId);
    }
    return this.db.transaction(() => this.ensureUserInTx(userId))();
  }

  ensureUserInTx(userId: string): UserRow {
    const now = this.clock.now();
    const seasonId = getCurrentSeasonId(this.db);
    const existing = this.getUser(userId);
    if (existing) {
      if (existing.archived === 1) {
        // Rejoining member: unarchive. Only mint JOIN_GRANT if they haven't already had one in this season.
        const alreadyGranted = this.db
          .prepare(
            `SELECT 1 FROM ledger_events WHERE user_id = ? AND season_id = ? AND event_type = 'join_grant' LIMIT 1`,
          )
          .get(userId, seasonId);

        this.db
          .prepare(
            'UPDATE users SET archived = 0, archived_at = NULL, updated_at = ? WHERE user_id = ?',
          )
          .run(now, userId);

        if (!alreadyGranted) {
          this.applyBalanceDeltaInTx(
            userId,
            this.cfg.JOIN_GRANT,
            'join_grant',
            'user',
            userId,
            seasonId,
            now,
          );
        }
        return this.getUser(userId)!;
      }
      return existing;
    }

    this.db
      .prepare(
        `INSERT INTO users (user_id, balance, locked, dm_status, nickname_opt_out, locked_out_until, archived, archived_at, joined_season_id, created_at, updated_at)
         VALUES (?, 0, 0, 'unknown', 0, NULL, 0, NULL, ?, ?, ?)`,
      )
      .run(userId, seasonId, now, now);

    this.applyBalanceDeltaInTx(
      userId,
      this.cfg.JOIN_GRANT,
      'join_grant',
      'user',
      userId,
      seasonId,
      now,
    );

    return this.getUser(userId)!;
  }

  /**
   * Single choke point for EVERY balance mutation in the system.
   * Writes one append-only ledger_events row and updates users.balance atomically.
   */
  applyBalanceDeltaInTx(
    userId: string,
    delta: number,
    eventType: LedgerEventType,
    refType: string,
    refId: string,
    seasonId: number = getCurrentSeasonId(this.db),
    timestampMs: number = this.clock.now(),
  ): void {
    const monthKey = getManilaMonthKey(timestampMs);
    const weekKey = getManilaWeekKey(timestampMs);

    this.db
      .prepare(
        `INSERT INTO ledger_events (season_id, user_id, delta, event_type, ref_type, ref_id, month_key, week_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(seasonId, userId, delta, eventType, refType, refId, monthKey, weekKey, timestampMs);

    const res = this.db
      .prepare('UPDATE users SET balance = balance + ?, updated_at = ? WHERE user_id = ?')
      .run(delta, timestampMs, userId);

    if (res.changes !== 1) {
      throw new EconomyError('USER_NOT_FOUND', `User ${userId} not found for balance update`);
    }
  }

  /**
   * Lock escrow for a trade or wager. Allowed iff available - amount >= DEBT_FLOOR.
   */
  lockEscrowInTx(userId: string, amount: number): void {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new EconomyError('INVALID_AMOUNT', 'Amount must be a positive integer.');
    }
    const user = this.ensureUserInTx(userId);
    const available = getAvailableBalance(user);
    if (available - amount < this.cfg.DEBT_FLOOR) {
      const maxSpend = Math.max(0, available - this.cfg.DEBT_FLOOR);
      throw new EconomyError(
        'INSUFFICIENT_AVAILABLE',
        `Not enough tokens for ${amount} — you can spend up to ${maxSpend} right now (balance can dip down to ${this.cfg.DEBT_FLOOR}).`,
      );
    }
    const now = this.clock.now();
    this.db
      .prepare('UPDATE users SET locked = locked + ?, updated_at = ? WHERE user_id = ?')
      .run(amount, now, userId);
  }

  /**
   * Release previously locked escrow without transferring tokens (refund/void/cancel).
   */
  unlockEscrowInTx(userId: string, amount: number): void {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new EconomyError('INVALID_AMOUNT', 'Amount must be a positive integer.');
    }
    const user = this.getUser(userId);
    if (!user || user.locked < amount) {
      throw new EconomyError(
        'ESCROW_UNDERFLOW',
        `Cannot unlock ${amount} token(s) for user ${userId} (locked=${user?.locked ?? 0}).`,
      );
    }
    const now = this.clock.now();
    this.db
      .prepare('UPDATE users SET locked = locked - ?, updated_at = ? WHERE user_id = ?')
      .run(amount, now, userId);
  }

  /**
   * Settle an escrowed 1-for-1 transfer: unlocks payer's escrow and transfers amount to payee.
   * Untaxed 1-for-1 transfer.
   */
  settleEscrowTransferInTx(
    payerId: string,
    payeeId: string,
    amount: number,
    outType: 'trade_transfer_out' | 'wager_transfer_out',
    inType: 'trade_transfer_in' | 'wager_transfer_in',
    refType: 'trade' | 'wager',
    refId: string,
    seasonId: number,
  ): void {
    this.unlockEscrowInTx(payerId, amount);
    this.ensureUserInTx(payeeId);
    const now = this.clock.now();
    this.applyBalanceDeltaInTx(payerId, -amount, outType, refType, refId, seasonId, now);
    this.applyBalanceDeltaInTx(payeeId, amount, inType, refType, refId, seasonId, now);
  }

  /**
   * Apply flake penalty on flaker -> requestor.
   * If paying FLAKE_FINE would put flaker's available balance below DEBT_FLOOR,
   * apply a 7-day lockout instead (no fine).
   */
  applyFlakePenaltyInTx(
    flakerId: string,
    requestorId: string,
    tradeId: number,
    seasonId: number,
  ): FlakePenaltyResult {
    const now = this.clock.now();
    const flaker = this.ensureUserInTx(flakerId);
    this.ensureUserInTx(requestorId);

    const flakerAvailable = getAvailableBalance(flaker);
    if (flakerAvailable - this.cfg.FLAKE_FINE >= this.cfg.DEBT_FLOOR) {
      this.applyBalanceDeltaInTx(
        flakerId,
        -this.cfg.FLAKE_FINE,
        'flake_fine_out',
        'trade',
        String(tradeId),
        seasonId,
        now,
      );
      this.applyBalanceDeltaInTx(
        requestorId,
        this.cfg.FLAKE_FINE,
        'flake_fine_in',
        'trade',
        String(tradeId),
        seasonId,
        now,
      );
      return { outcome: 'fine', fineAmount: this.cfg.FLAKE_FINE, lockedOutUntil: null };
    }

    const base = flaker.locked_out_until && flaker.locked_out_until > now ? flaker.locked_out_until : now;
    const lockedOutUntil = Math.max(base, now + this.cfg.FLAKE_LOCKOUT_MS);
    this.db
      .prepare('UPDATE users SET locked_out_until = ?, updated_at = ? WHERE user_id = ?')
      .run(lockedOutUntil, now, flakerId);

    return { outcome: 'lockout', fineAmount: 0, lockedOutUntil };
  }

  getMonthlyBonusCount(userId: string, atMs: number = this.clock.now()): number {
    const monthKey = getManilaMonthKey(atMs);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ledger_events
         WHERE user_id = ? AND event_type = 'bonus_mint' AND month_key = ?`,
      )
      .get(userId, monthKey) as { cnt: number };
    return row.cnt;
  }

  checkBonusEligibility(userId: string, atMs: number = this.clock.now()): BonusEligibility {
    const user = this.ensureUser(userId);
    const monthlyCount = this.getMonthlyBonusCount(userId, atMs);
    if (user.archived === 1) {
      return {
        eligible: false,
        reason: 'archived',
        currentBalance: user.balance,
        monthlyCount,
      };
    }
    if (user.balance >= this.cfg.SOFT_CAP) {
      return {
        eligible: false,
        reason: 'soft_cap',
        currentBalance: user.balance,
        monthlyCount,
      };
    }
    if (this.cfg.BONUS_MONTHLY_CAP !== null && monthlyCount >= this.cfg.BONUS_MONTHLY_CAP) {
      return {
        eligible: false,
        reason: 'monthly_cap',
        currentBalance: user.balance,
        monthlyCount,
      };
    }
    return { eligible: true, currentBalance: user.balance, monthlyCount };
  }

  mintBonusInTx(
    beneficiaryId: string,
    voteId: number,
    seasonId: number = getCurrentSeasonId(this.db),
  ): BonusEligibility {
    const now = this.clock.now();
    const user = this.getUser(beneficiaryId);
    if (!user || user.archived === 1) {
      return {
        eligible: false,
        reason: 'archived',
        currentBalance: user?.balance ?? 0,
        monthlyCount: this.getMonthlyBonusCount(beneficiaryId, now),
      };
    }
    const monthlyCount = this.getMonthlyBonusCount(beneficiaryId, now);
    if (user.balance >= this.cfg.SOFT_CAP) {
      return {
        eligible: false,
        reason: 'soft_cap',
        currentBalance: user.balance,
        monthlyCount,
      };
    }
    if (this.cfg.BONUS_MONTHLY_CAP !== null && monthlyCount >= this.cfg.BONUS_MONTHLY_CAP) {
      return {
        eligible: false,
        reason: 'monthly_cap',
        currentBalance: user.balance,
        monthlyCount,
      };
    }
    this.applyBalanceDeltaInTx(
      beneficiaryId,
      this.cfg.BONUS_AMOUNT,
      'bonus_mint',
      'vote',
      String(voteId),
      seasonId,
      now,
    );
    return {
      eligible: true,
      currentBalance: user.balance + this.cfg.BONUS_AMOUNT,
      monthlyCount: monthlyCount + 1,
    };
  }

  /**
   * Burn tokens for a perk. Requires available >= cost (cannot burn into debt).
   */
  burnForPerkInTx(
    userId: string,
    cost: number,
    perkUsageId: number,
    seasonId: number = getCurrentSeasonId(this.db),
  ): void {
    if (!Number.isInteger(cost) || cost <= 0) {
      throw new EconomyError('INVALID_AMOUNT', 'Perk cost must be a positive integer.');
    }
    const user = this.ensureUserInTx(userId);
    const available = getAvailableBalance(user);
    if (available < cost) {
      throw new EconomyError(
        'INSUFFICIENT_AVAILABLE',
        `You need ${cost} available token(s) to use this perk (you have ${available}).`,
      );
    }
    this.applyBalanceDeltaInTx(
      userId,
      -cost,
      'perk_burn',
      'perk',
      String(perkUsageId),
      seasonId,
      this.clock.now(),
    );
  }

  clearExpiredLockouts(): string[] {
    const now = this.clock.now();
    return this.db.transaction(() => {
      const expired = this.db
        .prepare(
          'SELECT user_id FROM users WHERE locked_out_until IS NOT NULL AND locked_out_until <= ?',
        )
        .all(now) as Array<{ user_id: string }>;
      if (expired.length === 0) return [];
      this.db
        .prepare(
          'UPDATE users SET locked_out_until = NULL, updated_at = ? WHERE locked_out_until IS NOT NULL AND locked_out_until <= ?',
        )
        .run(now, now);
      return expired.map((r) => r.user_id);
    })();
  }

  setDmStatus(userId: string, status: 'enabled' | 'disabled'): void {
    this.db.transaction(() => {
      this.ensureUserInTx(userId);
      this.db
        .prepare('UPDATE users SET dm_status = ?, updated_at = ? WHERE user_id = ?')
        .run(status, this.clock.now(), userId);
    })();
  }

  setNicknameOptOut(userId: string, optOut: boolean): void {
    this.db.transaction(() => {
      this.ensureUserInTx(userId);
      this.db
        .prepare('UPDATE users SET nickname_opt_out = ?, updated_at = ? WHERE user_id = ?')
        .run(optOut ? 1 : 0, this.clock.now(), userId);
    })();
  }

  /**
   * Verifies that:
   * 1. Every user's balance equals SUM(delta) from ledger_events.
   * 2. Every user's locked amount equals the sum of active escrows in trades + wagers.
   * 3. No active user has available < DEBT_FLOOR.
   */
  verifyConsistency(): ConsistencyReport {
    const users = this.db.prepare('SELECT * FROM users').all() as UserRow[];
    const ledgerSums = new Map<string, number>();
    const ledgerRows = this.db
      .prepare('SELECT user_id, COALESCE(SUM(delta), 0) AS total FROM ledger_events GROUP BY user_id')
      .all() as Array<{ user_id: string; total: number }>;
    for (const row of ledgerRows) {
      ledgerSums.set(row.user_id, row.total);
    }

    const expectedLocked = new Map<string, number>();
    const addLocked = (uid: string, amt: number) => {
      expectedLocked.set(uid, (expectedLocked.get(uid) ?? 0) + amt);
    };

    const activeTradeEscrows = this.db
      .prepare(
        `SELECT requestor_id, COALESCE(SUM(amount), 0) AS total
         FROM trades
         WHERE status IN ('pending', 'accepted', 'started', 'completion_pending', 'flake_pending', 'disputed')
         GROUP BY requestor_id`,
      )
      .all() as Array<{ requestor_id: string; total: number }>;
    for (const row of activeTradeEscrows) {
      addLocked(row.requestor_id, row.total);
    }

    const activeCreatorWagers = this.db
      .prepare(
        `SELECT creator_id, COALESCE(SUM(amount), 0) AS total
         FROM wagers
         WHERE status IN ('posted', 'active', 'winner_reported', 'disputed')
         GROUP BY creator_id`,
      )
      .all() as Array<{ creator_id: string; total: number }>;
    for (const row of activeCreatorWagers) {
      addLocked(row.creator_id, row.total);
    }

    const activeOpponentWagers = this.db
      .prepare(
        `SELECT opponent_id, COALESCE(SUM(amount), 0) AS total
         FROM wagers
         WHERE status IN ('active', 'winner_reported', 'disputed')
         GROUP BY opponent_id`,
      )
      .all() as Array<{ opponent_id: string; total: number }>;
    for (const row of activeOpponentWagers) {
      addLocked(row.opponent_id, row.total);
    }

    const issues: ConsistencyIssue[] = [];
    for (const u of users) {
      const sumDelta = ledgerSums.get(u.user_id) ?? 0;
      if (u.balance !== sumDelta) {
        issues.push({
          userId: u.user_id,
          kind: 'balance_mismatch',
          expected: sumDelta,
          actual: u.balance,
        });
      }
      const expLock = expectedLocked.get(u.user_id) ?? 0;
      if (u.locked !== expLock) {
        issues.push({
          userId: u.user_id,
          kind: 'locked_mismatch',
          expected: expLock,
          actual: u.locked,
        });
      }
      if (u.archived === 0 && getAvailableBalance(u) < this.cfg.DEBT_FLOOR) {
        issues.push({
          userId: u.user_id,
          kind: 'below_debt_floor',
          expected: this.cfg.DEBT_FLOOR,
          actual: getAvailableBalance(u),
        });
      }
    }

    return {
      ok: issues.length === 0,
      checkedUsers: users.length,
      issues,
    };
  }
}
