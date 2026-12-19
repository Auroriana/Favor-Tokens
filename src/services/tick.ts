import { ECONOMY, EconomyConfig } from '../config.js';
import { DB, getCurrentSeasonId, getMeta, setMeta } from '../db/database.js';
import { Clock, getManilaDateKey, systemClock } from '../time.js';
import { EconomyService, FlakePenaltyResult } from './economy.js';
import { TradeRow } from './trades.js';
import { VoteResolutionEvent, VoteService } from './votes.js';
import { WagerRow, WagerService } from './wagers.js';

export interface DueReminder {
  id: number;
  target_type: 'trade' | 'wager';
  target_id: number;
  user_id: string;
  kind: 'completion_confirm' | 'flake_response' | 'wager_confirm';
  due_at: number;
  expires_at: number;
  is_private: boolean;
  channel_id: string | null;
}

export interface DueNicknameRevert {
  id: number;
  user_id: string;
  target_user_id: string;
  previous_nickname: string | null;
  new_nickname: string | null;
  revert_at: number;
}

export interface TickResult {
  expiredPendingTrades: TradeRow[];
  expiredNoStartTrades: TradeRow[];
  autoCompletedTrades: TradeRow[];
  uncontestedFlakedTrades: Array<{ trade: TradeRow; penalty: FlakePenaltyResult }>;
  voidedStartedTrades: TradeRow[];
  expiredPostedWagers: WagerRow[];
  autoConfirmedWagers: WagerRow[];
  resolvedVotes: VoteResolutionEvent[];
  clearedLockouts: string[];
  dueReminders: DueReminder[];
  dueNicknameReverts: DueNicknameRevert[];
  dailySnapshotTaken: string | null;
}

export class TickService {
  private readonly db: DB;
  private readonly economy: EconomyService;
  private readonly wagers: WagerService;
  private readonly votes: VoteService;
  private readonly clock: Clock;
  private readonly cfg: EconomyConfig;

  constructor(
    db: DB,
    economy: EconomyService,
    wagers: WagerService,
    votes: VoteService,
    clock: Clock = systemClock,
    cfg: EconomyConfig = ECONOMY,
  ) {
    this.db = db;
    this.economy = economy;
    this.wagers = wagers;
    this.votes = votes;
    this.clock = clock;
    this.cfg = cfg;
  }

  runTick(): TickResult {
    const expiredPendingTrades = this.expirePendingTrades();
    const expiredNoStartTrades = this.expireNoStartTrades();
    const autoCompletedTrades = this.autoCompleteTrades();
    const uncontestedFlakedTrades = this.processUncontestedFlakes();
    const voidedStartedTrades = this.voidTimedOutStartedTrades();
    const expiredPostedWagers = this.expirePostedWagers();
    const autoConfirmedWagers = this.autoConfirmWagers();
    const resolvedVotes = this.votes.resolveExpiredVotes();
    const clearedLockouts = this.economy.clearExpiredLockouts();
    const dueReminders = this.claimDueReminders();
    const dueNicknameReverts = this.findDueNicknameReverts();
    const dailySnapshotTaken = this.maybeCaptureDailySnapshots();

    return {
      expiredPendingTrades,
      expiredNoStartTrades,
      autoCompletedTrades,
      uncontestedFlakedTrades,
      voidedStartedTrades,
      expiredPostedWagers,
      autoConfirmedWagers,
      resolvedVotes,
      clearedLockouts,
      dueReminders,
      dueNicknameReverts,
      dailySnapshotTaken,
    };
  }

  private expirePendingTrades(): TradeRow[] {
    const now = this.clock.now();
    const ids = this.db
      .prepare(`SELECT id FROM trades WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .all(now) as Array<{ id: number }>;

    const out: TradeRow[] = [];
    for (const { id } of ids) {
      const row = this.db.transaction(() => {
        const t = this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow | undefined;
        if (!t || t.status !== 'pending' || !t.expires_at || t.expires_at > now) return null;
        this.db
          .prepare(`UPDATE trades SET status = 'expired', expires_at = NULL, resolved_at = ? WHERE id = ?`)
          .run(now, id);
        this.economy.unlockEscrowInTx(t.requestor_id, t.amount);
        return this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow;
      })();
      if (row) out.push(row);
    }
    return out;
  }

  private expireNoStartTrades(): TradeRow[] {
    const now = this.clock.now();
    const ids = this.db
      .prepare(`SELECT id FROM trades WHERE status = 'accepted' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .all(now) as Array<{ id: number }>;

    const out: TradeRow[] = [];
    for (const { id } of ids) {
      const row = this.db.transaction(() => {
        const t = this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow | undefined;
        if (!t || t.status !== 'accepted' || !t.expires_at || t.expires_at > now) return null;
        this.db
          .prepare(
            `UPDATE trades SET status = 'expired_nostart', expires_at = NULL, resolved_at = ? WHERE id = ?`,
          )
          .run(now, id);
        this.economy.unlockEscrowInTx(t.requestor_id, t.amount);
        return this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow;
      })();
      if (row) out.push(row);
    }
    return out;
  }

  private autoCompleteTrades(): TradeRow[] {
    const now = this.clock.now();
    const ids = this.db
      .prepare(
        `SELECT id FROM trades WHERE status = 'completion_pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(now) as Array<{ id: number }>;

    const out: TradeRow[] = [];
    for (const { id } of ids) {
      const row = this.db.transaction(() => {
        const t = this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow | undefined;
        if (!t || t.status !== 'completion_pending' || !t.expires_at || t.expires_at > now || !t.acceptor_id) {
          return null;
        }
        this.db
          .prepare(
            `UPDATE trades SET status = 'auto_completed', expires_at = NULL, resolved_at = ? WHERE id = ?`,
          )
          .run(now, id);
        this.db
          .prepare(
            `UPDATE reminders SET cancelled_at = ? WHERE target_type = 'trade' AND target_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
          )
          .run(now, id);
        this.economy.settleEscrowTransferInTx(
          t.requestor_id,
          t.acceptor_id,
          t.amount,
          'trade_transfer_out',
          'trade_transfer_in',
          'trade',
          String(id),
          t.season_id,
        );
        return this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow;
      })();
      if (row) out.push(row);
    }
    return out;
  }

  private processUncontestedFlakes(): Array<{ trade: TradeRow; penalty: FlakePenaltyResult }> {
    const now = this.clock.now();
    const ids = this.db
      .prepare(
        `SELECT id FROM trades WHERE status = 'flake_pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(now) as Array<{ id: number }>;

    const out: Array<{ trade: TradeRow; penalty: FlakePenaltyResult }> = [];
    for (const { id } of ids) {
      const res = this.db.transaction(() => {
        const t = this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow | undefined;
        if (!t || t.status !== 'flake_pending' || !t.expires_at || t.expires_at > now || !t.acceptor_id) {
          return null;
        }
        this.db
          .prepare(`UPDATE trades SET status = 'flaked', expires_at = NULL, resolved_at = ? WHERE id = ?`)
          .run(now, id);
        this.db
          .prepare(
            `UPDATE reminders SET cancelled_at = ? WHERE target_type = 'trade' AND target_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
          )
          .run(now, id);
        this.economy.unlockEscrowInTx(t.requestor_id, t.amount);
        const penalty = this.economy.applyFlakePenaltyInTx(
          t.acceptor_id,
          t.requestor_id,
          id,
          t.season_id,
        );
        return {
          trade: this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow,
          penalty,
        };
      })();
      if (res) out.push(res);
    }
    return out;
  }

  private voidTimedOutStartedTrades(): TradeRow[] {
    const now = this.clock.now();
    const ids = this.db
      .prepare(`SELECT id FROM trades WHERE status = 'started' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .all(now) as Array<{ id: number }>;

    const out: TradeRow[] = [];
    for (const { id } of ids) {
      const row = this.db.transaction(() => {
        const t = this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow | undefined;
        if (!t || t.status !== 'started' || !t.expires_at || t.expires_at > now) return null;
        this.db
          .prepare(`UPDATE trades SET status = 'void', expires_at = NULL, resolved_at = ? WHERE id = ?`)
          .run(now, id);
        this.economy.unlockEscrowInTx(t.requestor_id, t.amount);
        return this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow;
      })();
      if (row) out.push(row);
    }
    return out;
  }

  private expirePostedWagers(): WagerRow[] {
    const now = this.clock.now();
    const ids = this.db
      .prepare(`SELECT id FROM wagers WHERE status = 'posted' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .all(now) as Array<{ id: number }>;

    const out: WagerRow[] = [];
    for (const { id } of ids) {
      const row = this.db.transaction(() => {
        const w = this.wagers.getWager(id);
        if (!w || w.status !== 'posted' || !w.expires_at || w.expires_at > now) return null;
        this.db
          .prepare(`UPDATE wagers SET status = 'expired', expires_at = NULL, resolved_at = ? WHERE id = ?`)
          .run(now, id);
        this.economy.unlockEscrowInTx(w.creator_id, w.amount);
        return this.wagers.getWager(id)!;
      })();
      if (row) out.push(row);
    }
    return out;
  }

  private autoConfirmWagers(): WagerRow[] {
    const now = this.clock.now();
    const ids = this.db
      .prepare(
        `SELECT id FROM wagers WHERE status = 'winner_reported' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(now) as Array<{ id: number }>;

    const out: WagerRow[] = [];
    for (const { id } of ids) {
      const row = this.db.transaction(() => {
        const w = this.wagers.getWager(id);
        if (
          !w ||
          w.status !== 'winner_reported' ||
          !w.expires_at ||
          w.expires_at > now ||
          !w.reported_winner_id
        ) {
          return null;
        }
        return this.wagers.settleWinnerInTx(w, w.reported_winner_id, 'auto_completed');
      })();
      if (row) out.push(row);
    }
    return out;
  }

  private claimDueReminders(): DueReminder[] {
    const now = this.clock.now();
    return this.db.transaction(() => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM reminders
           WHERE sent_at IS NULL AND cancelled_at IS NULL AND due_at <= ?
           ORDER BY due_at ASC`,
        )
        .all(now) as Array<{
        id: number;
        target_type: 'trade' | 'wager';
        target_id: number;
        user_id: string;
        kind: 'completion_confirm' | 'flake_response' | 'wager_confirm';
        due_at: number;
      }>;

      const due: DueReminder[] = [];
      for (const rem of candidates) {
        if (rem.target_type === 'trade') {
          const t = this.db
            .prepare('SELECT status, expires_at, is_private, channel_id FROM trades WHERE id = ?')
            .get(rem.target_id) as
            | { status: string; expires_at: number | null; is_private: number; channel_id: string | null }
            | undefined;

          const expectedStatus =
            rem.kind === 'completion_confirm' ? 'completion_pending' : 'flake_pending';

          if (!t || t.status !== expectedStatus || !t.expires_at) {
            this.db.prepare('UPDATE reminders SET cancelled_at = ? WHERE id = ?').run(now, rem.id);
            continue;
          }
          this.db.prepare('UPDATE reminders SET sent_at = ? WHERE id = ?').run(now, rem.id);
          due.push({
            ...rem,
            expires_at: t.expires_at,
            is_private: t.is_private === 1,
            channel_id: t.channel_id,
          });
        } else {
          const w = this.db
            .prepare('SELECT status, expires_at, channel_id FROM wagers WHERE id = ?')
            .get(rem.target_id) as
            | { status: string; expires_at: number | null; channel_id: string | null }
            | undefined;

          if (!w || w.status !== 'winner_reported' || !w.expires_at) {
            this.db.prepare('UPDATE reminders SET cancelled_at = ? WHERE id = ?').run(now, rem.id);
            continue;
          }
          this.db.prepare('UPDATE reminders SET sent_at = ? WHERE id = ?').run(now, rem.id);
          due.push({
            ...rem,
            expires_at: w.expires_at,
            is_private: false,
            channel_id: w.channel_id,
          });
        }
      }
      return due;
    })();
  }

  private findDueNicknameReverts(): DueNicknameRevert[] {
    const now = this.clock.now();
    return this.db
      .prepare(
        `SELECT id, user_id, target_user_id, previous_nickname, new_nickname, revert_at
         FROM perks_used
         WHERE revert_at IS NOT NULL AND reverted_at IS NULL AND revert_at <= ? AND target_user_id IS NOT NULL`,
      )
      .all(now) as DueNicknameRevert[];
  }

  markNicknameReverted(perkUsageId: number): void {
    this.db
      .prepare('UPDATE perks_used SET reverted_at = ? WHERE id = ? AND reverted_at IS NULL')
      .run(this.clock.now(), perkUsageId);
  }

  private maybeCaptureDailySnapshots(): string | null {
    const now = this.clock.now();
    const todayManila = getManilaDateKey(now);
    const lastDate = getMeta(this.db, 'last_daily_snapshot_date');
    if (lastDate === todayManila) return null;

    this.db.transaction(() => {
      const seasonId = getCurrentSeasonId(this.db);
      const users = this.db
        .prepare('SELECT user_id, balance, locked, archived FROM users')
        .all() as Array<{ user_id: string; balance: number; locked: number; archived: number }>;

      const insertBal = this.db.prepare(
        `INSERT OR REPLACE INTO daily_balance_snapshots (snapshot_date, season_id, user_id, balance, locked, archived, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const u of users) {
        insertBal.run(todayManila, seasonId, u.user_id, u.balance, u.locked, u.archived, now);
      }

      const tradeStateRows = this.db
        .prepare('SELECT status, COUNT(*) AS cnt FROM trades WHERE season_id = ? GROUP BY status')
        .all(seasonId) as Array<{ status: string; cnt: number }>;
      const tradeCounts: Record<string, number> = {};
      let totalTrades = 0;
      let disputedTrades = 0;
      for (const r of tradeStateRows) {
        tradeCounts[r.status] = r.cnt;
        totalTrades += r.cnt;
        if (r.status === 'disputed' || r.status === 'resolved_completed' || r.status === 'resolved_flaked') {
          disputedTrades += r.cnt;
        }
      }

      const wagerStateRows = this.db
        .prepare('SELECT status, COUNT(*) AS cnt FROM wagers WHERE season_id = ? GROUP BY status')
        .all(seasonId) as Array<{ status: string; cnt: number }>;
      const wagerCounts: Record<string, number> = {};
      for (const r of wagerStateRows) {
        wagerCounts[r.status] = r.cnt;
      }

      const perkBurnRow = this.db
        .prepare('SELECT COALESCE(SUM(cost), 0) AS total FROM perks_used WHERE season_id = ?')
        .get(seasonId) as { total: number };

      const bonusRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(delta), 0) AS total FROM ledger_events WHERE season_id = ? AND event_type = 'bonus_mint'`,
        )
        .get(seasonId) as { total: number };

      const ttaRow = this.db
        .prepare(
          `SELECT AVG(accepted_at - created_at) AS avg_tta FROM trades WHERE season_id = ? AND accepted_at IS NOT NULL`,
        )
        .get(seasonId) as { avg_tta: number | null };

      const disputeVoteRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM votes WHERE season_id = ? AND vote_type = 'trade_dispute'`,
        )
        .get(seasonId) as { cnt: number };

      const disputeCount = Math.max(disputedTrades, disputeVoteRow.cnt);
      const disputeRate = totalTrades > 0 ? disputeCount / totalTrades : 0;

      this.db
        .prepare(
          `INSERT OR REPLACE INTO daily_telemetry_snapshots
           (snapshot_date, season_id, trade_counts_json, wager_counts_json, perk_burns_total, bonus_mints_total, avg_time_to_accept_ms, dispute_rate, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          todayManila,
          seasonId,
          JSON.stringify(tradeCounts),
          JSON.stringify(wagerCounts),
          perkBurnRow.total,
          bonusRow.total,
          ttaRow.avg_tta !== null ? Math.round(ttaRow.avg_tta) : null,
          disputeRate,
          now,
        );

      setMeta(this.db, 'last_daily_snapshot_date', todayManila);
    })();

    return todayManila;
  }
}
