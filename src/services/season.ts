import { ECONOMY, EconomyConfig } from '../config.js';
import { DB, getCurrentSeasonId, setMeta } from '../db/database.js';
import { Clock, systemClock } from '../time.js';
import { EconomyService, UserRow } from './economy.js';
import { LeaderboardReport, LeaderboardService } from './leaderboard.js';
import { TradeRow } from './trades.js';
import { WagerRow } from './wagers.js';
import { VoteRow } from './votes.js';

export interface SeasonResetBlockers {
  trades: TradeRow[];
  wagers: WagerRow[];
  votes: VoteRow[];
}

export type SeasonResetResult =
  | {
      ok: true;
      alreadyReset: true;
      currentSeasonId: number;
    }
  | {
      ok: true;
      alreadyReset: false;
      oldSeasonId: number;
      newSeasonId: number;
      resetUserCount: number;
      leaderboard: LeaderboardReport;
    }
  | {
      ok: false;
      code: 'OPEN_ITEMS';
      blockers: SeasonResetBlockers;
    };

export interface MemberLeaveResult {
  archived: boolean;
  voidedTradeIds: number[];
  voidedWagerIds: number[];
  voidedVoteIds: number[];
  forgivenDebt: number;
  removedBalance: number;
}

export class SeasonService {
  private readonly db: DB;
  private readonly economy: EconomyService;
  private readonly leaderboard: LeaderboardService;
  private readonly clock: Clock;
  private readonly cfg: EconomyConfig;

  constructor(
    db: DB,
    economy: EconomyService,
    clock: Clock = systemClock,
    cfg: EconomyConfig = ECONOMY,
  ) {
    this.db = db;
    this.economy = economy;
    this.leaderboard = new LeaderboardService(db);
    this.clock = clock;
    this.cfg = cfg;
  }

  getBlockers(): SeasonResetBlockers {
    const trades = this.db
      .prepare(
        `SELECT * FROM trades
         WHERE status IN ('pending', 'accepted', 'started', 'completion_pending', 'flake_pending', 'disputed')
         ORDER BY id ASC`,
      )
      .all() as TradeRow[];

    const wagers = this.db
      .prepare(
        `SELECT * FROM wagers
         WHERE status IN ('posted', 'active', 'winner_reported', 'disputed')
         ORDER BY id ASC`,
      )
      .all() as WagerRow[];

    const votes = this.db
      .prepare(`SELECT * FROM votes WHERE status = 'open' ORDER BY id ASC`)
      .all() as VoteRow[];

    return { trades, wagers, votes };
  }

  executeSeasonReset(expectedSeasonId: number): SeasonResetResult {
    return this.db.transaction((): SeasonResetResult => {
      const currentSeasonId = getCurrentSeasonId(this.db);
      // Idempotency guard: if this season was already reset, no-op!
      if (currentSeasonId !== expectedSeasonId) {
        return { ok: true, alreadyReset: true, currentSeasonId };
      }

      const blockers = this.getBlockers();
      if (blockers.trades.length > 0 || blockers.wagers.length > 0 || blockers.votes.length > 0) {
        return { ok: false, code: 'OPEN_ITEMS', blockers };
      }

      const now = this.clock.now();
      const lb = this.leaderboard.computeLeaderboard(currentSeasonId);
      const favorsWinnerIds = new Set(lb.mostFavorsWinners.map((w) => w.userId));
      const burnWinnerIds = new Set(lb.mostBurnedWinners.map((w) => w.userId));
      const statsByUser = new Map(lb.stats.map((s) => [s.userId, s]));

      const activeUsers = this.db
        .prepare('SELECT * FROM users WHERE archived = 0 ORDER BY user_id ASC')
        .all() as UserRow[];

      const insertSnap = this.db.prepare(
        `INSERT INTO season_snapshots
         (season_id, user_id, final_balance, favors_completed_raw, favors_completed_capped, unique_requestors, tokens_burned, wagers_won, is_favors_winner, is_burn_winner, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const u of activeUsers) {
        const s = statsByUser.get(u.user_id);
        insertSnap.run(
          currentSeasonId,
          u.user_id,
          u.balance,
          s?.favorsCompletedRaw ?? 0,
          s?.favorsCompletedCapped ?? 0,
          s?.uniqueRequestors ?? 0,
          s?.tokensBurned ?? 0,
          s?.wagersWon ?? 0,
          favorsWinnerIds.has(u.user_id) ? 1 : 0,
          burnWinnerIds.has(u.user_id) ? 1 : 0,
          now,
        );
      }

      const newSeasonId = currentSeasonId + 1;
      setMeta(this.db, 'current_season_id', String(newSeasonId));
      setMeta(this.db, 'season_started_at', String(now));

      for (const u of activeUsers) {
        const delta = this.cfg.JOIN_GRANT - u.balance;
        if (delta !== 0) {
          this.economy.applyBalanceDeltaInTx(
            u.user_id,
            delta,
            'season_reset',
            'season',
            String(newSeasonId),
            newSeasonId,
            now,
          );
        }
        this.db
          .prepare('UPDATE users SET locked = 0, locked_out_until = NULL, updated_at = ? WHERE user_id = ?')
          .run(now, u.user_id);
      }

      return {
        ok: true,
        alreadyReset: false,
        oldSeasonId: currentSeasonId,
        newSeasonId,
        resetUserCount: activeUsers.length,
        leaderboard: lb,
      };
    })();
  }

  /**
   * Member leave hook (guildMemberRemove):
   * - Every non-terminal trade and wager involving the leaver becomes Void.
   * - Escrow returns to whoever stays (and leaver's own locks are cleared).
   * - Open votes involving the leaver as dispute party or bonus beneficiary are voided.
   * - Leaver's debt is forgiven; positive balance is removed from circulation.
   * - Leaver's user row is archived.
   */
  handleMemberLeave(userId: string): MemberLeaveResult {
    return this.db.transaction((): MemberLeaveResult => {
      const user = this.economy.getUser(userId);
      if (!user || user.archived === 1) {
        return {
          archived: false,
          voidedTradeIds: [],
          voidedWagerIds: [],
          voidedVoteIds: [],
          forgivenDebt: 0,
          removedBalance: 0,
        };
      }

      const now = this.clock.now();
      const seasonId = getCurrentSeasonId(this.db);
      const voidedTradeIds: number[] = [];
      const voidedWagerIds: number[] = [];
      const voidedVoteIds: number[] = [];

      // 1. Void all non-terminal trades involving the leaver
      const openTrades = this.db
        .prepare(
          `SELECT * FROM trades
           WHERE status IN ('pending', 'accepted', 'started', 'completion_pending', 'flake_pending', 'disputed')
             AND (requestor_id = ? OR acceptor_id = ?)`,
        )
        .all(userId, userId) as TradeRow[];

      for (const t of openTrades) {
        this.db
          .prepare(`UPDATE trades SET status = 'void', expires_at = NULL, resolved_at = ? WHERE id = ?`)
          .run(now, t.id);
        this.economy.unlockEscrowInTx(t.requestor_id, t.amount);
        this.db
          .prepare(
            `UPDATE reminders SET cancelled_at = ? WHERE target_type = 'trade' AND target_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
          )
          .run(now, t.id);
        voidedTradeIds.push(t.id);

        if (t.status === 'disputed') {
          const openVotes = this.db
            .prepare(`SELECT id FROM votes WHERE status = 'open' AND vote_type = 'trade_dispute' AND ref_id = ?`)
            .all(t.id) as Array<{ id: number }>;
          for (const v of openVotes) {
            this.db
              .prepare(`UPDATE votes SET status = 'void', outcome = 'party_left', resolved_at = ? WHERE id = ?`)
              .run(now, v.id);
            voidedVoteIds.push(v.id);
          }
        }
      }

      // 2. Void all non-terminal wagers involving the leaver
      const openWagers = this.db
        .prepare(
          `SELECT * FROM wagers
           WHERE status IN ('posted', 'active', 'winner_reported', 'disputed')
             AND (creator_id = ? OR opponent_id = ?)`,
        )
        .all(userId, userId) as WagerRow[];

      for (const w of openWagers) {
        this.db
          .prepare(`UPDATE wagers SET status = 'void', expires_at = NULL, resolved_at = ? WHERE id = ?`)
          .run(now, w.id);
        this.economy.unlockEscrowInTx(w.creator_id, w.amount);
        if (w.status !== 'posted') {
          this.economy.unlockEscrowInTx(w.opponent_id, w.amount);
        }
        this.db
          .prepare(
            `UPDATE reminders SET cancelled_at = ? WHERE target_type = 'wager' AND target_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
          )
          .run(now, w.id);
        voidedWagerIds.push(w.id);

        if (w.status === 'disputed') {
          const openVotes = this.db
            .prepare(`SELECT id FROM votes WHERE status = 'open' AND vote_type = 'wager_dispute' AND ref_id = ?`)
            .all(w.id) as Array<{ id: number }>;
          for (const v of openVotes) {
            this.db
              .prepare(`UPDATE votes SET status = 'void', outcome = 'party_left', resolved_at = ? WHERE id = ?`)
              .run(now, v.id);
            voidedVoteIds.push(v.id);
          }
        }
      }

      // 3. Void any open bonus votes targeting the leaver
      const openBonusVotes = this.db
        .prepare(`SELECT id FROM votes WHERE status = 'open' AND vote_type = 'bonus' AND beneficiary_id = ?`)
        .all(userId) as Array<{ id: number }>;
      for (const v of openBonusVotes) {
        this.db
          .prepare(`UPDATE votes SET status = 'void', outcome = 'beneficiary_left', resolved_at = ? WHERE id = ?`)
          .run(now, v.id);
        voidedVoteIds.push(v.id);
      }

      // 4. Forgive debt or remove positive balance from circulation via ledger_events
      const refreshed = this.economy.getUser(userId)!;
      let forgivenDebt = 0;
      let removedBalance = 0;

      if (refreshed.balance < 0) {
        forgivenDebt = -refreshed.balance;
        this.economy.applyBalanceDeltaInTx(
          userId,
          forgivenDebt,
          'leave_debt_forgiven',
          'user',
          userId,
          seasonId,
          now,
        );
      } else if (refreshed.balance > 0) {
        removedBalance = refreshed.balance;
        this.economy.applyBalanceDeltaInTx(
          userId,
          -removedBalance,
          'leave_balance_removed',
          'user',
          userId,
          seasonId,
          now,
        );
      }

      // 5. Archive user row
      this.db
        .prepare(
          `UPDATE users SET archived = 1, archived_at = ?, locked = 0, locked_out_until = NULL, updated_at = ?
           WHERE user_id = ?`,
        )
        .run(now, now, userId);

      return {
        archived: true,
        voidedTradeIds,
        voidedWagerIds,
        voidedVoteIds,
        forgivenDebt,
        removedBalance,
      };
    })();
  }
}
