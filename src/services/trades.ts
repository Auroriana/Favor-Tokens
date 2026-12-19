import { ECONOMY, EconomyConfig } from '../config.js';
import { DB, getCurrentSeasonId } from '../db/database.js';
import { Clock, systemClock } from '../time.js';
import { EconomyError, EconomyService, FlakePenaltyResult, isLockedOut } from './economy.js';

export type TradeKind = 'favor' | 'bounty';

export type TradeStatus =
  | 'pending'
  | 'accepted'
  | 'started'
  | 'completion_pending'
  | 'flake_pending'
  | 'disputed'
  | 'completed'
  | 'auto_completed'
  | 'resolved_completed'
  | 'flaked'
  | 'resolved_flaked'
  | 'declined'
  | 'expired'
  | 'cancelled'
  | 'cancelled_prestart'
  | 'expired_nostart'
  | 'cancelled_after_start'
  | 'void';

export const NON_TERMINAL_TRADE_STATUSES: readonly TradeStatus[] = [
  'pending',
  'accepted',
  'started',
  'completion_pending',
  'flake_pending',
  'disputed',
];

export interface TradeRow {
  id: number;
  season_id: number;
  kind: TradeKind;
  is_private: number;
  requestor_id: string;
  acceptor_id: string | null;
  amount: number;
  description: string;
  status: TradeStatus;
  requestor_confirmed_start: number;
  acceptor_confirmed_start: number;
  channel_id: string | null;
  message_id: string | null;
  dm_message_id: string | null;
  created_at: number;
  accepted_at: number | null;
  started_at: number | null;
  action_at: number | null;
  expires_at: number | null;
  resolved_at: number | null;
}

export type ActionResult<T = unknown> =
  | { ok: true; alreadyHandled?: false; data: T }
  | { ok: false; alreadyHandled: true; message: string }
  | { ok: false; alreadyHandled?: false; code: string; message: string };

export class TradeService {
  private readonly db: DB;
  private readonly economy: EconomyService;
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
    this.clock = clock;
    this.cfg = cfg;
  }

  getTrade(tradeId: number): TradeRow | undefined {
    return this.db.prepare('SELECT * FROM trades WHERE id = ?').get(tradeId) as
      | TradeRow
      | undefined;
  }

  setMessageIds(
    tradeId: number,
    ids: { channelId?: string; messageId?: string; dmMessageId?: string },
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (ids.channelId !== undefined) {
      sets.push('channel_id = ?');
      params.push(ids.channelId);
    }
    if (ids.messageId !== undefined) {
      sets.push('message_id = ?');
      params.push(ids.messageId);
    }
    if (ids.dmMessageId !== undefined) {
      sets.push('dm_message_id = ?');
      params.push(ids.dmMessageId);
    }
    if (sets.length === 0) return;
    params.push(tradeId);
    this.db.prepare(`UPDATE trades SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  listOpenTradesForUser(userId: string): TradeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM trades
         WHERE status IN ('pending', 'accepted', 'started', 'completion_pending', 'flake_pending', 'disputed')
           AND (requestor_id = ? OR acceptor_id = ?)
         ORDER BY created_at DESC`,
      )
      .all(userId, userId) as TradeRow[];
  }

  listNonTerminalTrades(): TradeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM trades
         WHERE status IN ('pending', 'accepted', 'started', 'completion_pending', 'flake_pending', 'disputed')
         ORDER BY id ASC`,
      )
      .all() as TradeRow[];
  }

  private countOpenRequestsInTx(userId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM trades WHERE requestor_id = ? AND status = 'pending'`)
      .get(userId) as { cnt: number };
    return row.cnt;
  }

  private cancelReminderInTx(tradeId: number, kind?: 'completion_confirm' | 'flake_response'): void {
    const now = this.clock.now();
    if (kind) {
      this.db
        .prepare(
          `UPDATE reminders SET cancelled_at = ?
           WHERE target_type = 'trade' AND target_id = ? AND kind = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
        )
        .run(now, tradeId, kind);
    } else {
      this.db
        .prepare(
          `UPDATE reminders SET cancelled_at = ?
           WHERE target_type = 'trade' AND target_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
        )
        .run(now, tradeId);
    }
  }

  createFavor(params: {
    requestorId: string;
    acceptorId: string;
    amount: number;
    description: string;
    isPrivate: boolean;
    channelId?: string;
  }): ActionResult<TradeRow> {
    const { requestorId, acceptorId, amount, description, isPrivate, channelId } = params;
    const trimmed = description.trim();
    if (requestorId === acceptorId) {
      return { ok: false, code: 'SELF_TARGET', message: 'You cannot request a favor from yourself.' };
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return { ok: false, code: 'INVALID_AMOUNT', message: 'Amount must be a positive whole number.' };
    }
    if (!trimmed) {
      return { ok: false, code: 'EMPTY_DESCRIPTION', message: 'Description cannot be empty.' };
    }

    try {
      const trade = this.db.transaction(() => {
        const now = this.clock.now();
        const seasonId = getCurrentSeasonId(this.db);
        this.economy.ensureUserInTx(requestorId);
        this.economy.ensureUserInTx(acceptorId);

        const openCount = this.countOpenRequestsInTx(requestorId);
        if (openCount >= this.cfg.MAX_OPEN_REQUESTS) {
          throw new EconomyError(
            'MAX_OPEN_REQUESTS',
            `You already have ${openCount} pending request(s)/bounty(ies). Max open is ${this.cfg.MAX_OPEN_REQUESTS}.`,
          );
        }

        this.economy.lockEscrowInTx(requestorId, amount);

        const expiresAt = now + this.cfg.PENDING_EXPIRY_MS;
        const info = this.db
          .prepare(
            `INSERT INTO trades (season_id, kind, is_private, requestor_id, acceptor_id, amount, description, status, channel_id, created_at, expires_at)
             VALUES (?, 'favor', ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .run(
            seasonId,
            isPrivate ? 1 : 0,
            requestorId,
            acceptorId,
            amount,
            trimmed,
            channelId ?? null,
            now,
            expiresAt,
          );

        return this.getTrade(Number(info.lastInsertRowid))!;
      })();

      return { ok: true, data: trade };
    } catch (err) {
      if (err instanceof EconomyError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  createBounty(params: {
    requestorId: string;
    amount: number;
    description: string;
    channelId?: string;
  }): ActionResult<TradeRow> {
    const { requestorId, amount, description, channelId } = params;
    const trimmed = description.trim();
    if (!Number.isInteger(amount) || amount <= 0) {
      return { ok: false, code: 'INVALID_AMOUNT', message: 'Amount must be a positive whole number.' };
    }
    if (!trimmed) {
      return { ok: false, code: 'EMPTY_DESCRIPTION', message: 'Description cannot be empty.' };
    }

    try {
      const trade = this.db.transaction(() => {
        const now = this.clock.now();
        const seasonId = getCurrentSeasonId(this.db);
        this.economy.ensureUserInTx(requestorId);

        const openCount = this.countOpenRequestsInTx(requestorId);
        if (openCount >= this.cfg.MAX_OPEN_REQUESTS) {
          throw new EconomyError(
            'MAX_OPEN_REQUESTS',
            `You already have ${openCount} pending request(s)/bounty(ies). Max open is ${this.cfg.MAX_OPEN_REQUESTS}.`,
          );
        }

        this.economy.lockEscrowInTx(requestorId, amount);

        const expiresAt = now + this.cfg.PENDING_EXPIRY_MS;
        const info = this.db
          .prepare(
            `INSERT INTO trades (season_id, kind, is_private, requestor_id, acceptor_id, amount, description, status, channel_id, created_at, expires_at)
             VALUES (?, 'bounty', 0, ?, NULL, ?, ?, 'pending', ?, ?, ?)`,
          )
          .run(seasonId, requestorId, amount, trimmed, channelId ?? null, now, expiresAt);

        return this.getTrade(Number(info.lastInsertRowid))!;
      })();

      return { ok: true, data: trade };
    } catch (err) {
      if (err instanceof EconomyError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  acceptFavor(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade) {
        return { ok: false, alreadyHandled: true, message: 'Trade not found or already handled.' };
      }
      if (trade.kind !== 'favor') {
        return { ok: false, code: 'WRONG_KIND', message: 'Use Claim for bounties.' };
      }
      if (trade.status !== 'pending') {
        return { ok: false, alreadyHandled: true, message: 'This favor was already handled.' };
      }
      if (trade.acceptor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the target user can accept this favor.' };
      }
      const now = this.clock.now();
      const actor = this.economy.ensureUserInTx(actorId);
      if (isLockedOut(actor, now)) {
        return {
          ok: false,
          code: 'LOCKED_OUT',
          message: 'You are currently locked out from accepting favors.',
        };
      }

      const expiresAt = now + this.cfg.ACCEPTED_START_EXPIRY_MS;
      this.db
        .prepare(
          `UPDATE trades SET status = 'accepted', accepted_at = ?, expires_at = ? WHERE id = ?`,
        )
        .run(now, expiresAt, tradeId);

      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  claimBounty(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade) {
        return { ok: false, alreadyHandled: true, message: 'Bounty not found or already handled.' };
      }
      if (trade.kind !== 'bounty') {
        return { ok: false, code: 'WRONG_KIND', message: 'This is not a bounty.' };
      }
      if (trade.status !== 'pending') {
        return { ok: false, alreadyHandled: true, message: 'This bounty was already claimed or closed.' };
      }
      if (trade.requestor_id === actorId) {
        return { ok: false, code: 'SELF_TARGET', message: 'You cannot claim your own bounty.' };
      }
      const now = this.clock.now();
      const actor = this.economy.ensureUserInTx(actorId);
      if (isLockedOut(actor, now)) {
        return {
          ok: false,
          code: 'LOCKED_OUT',
          message: 'You are currently locked out from claiming bounties.',
        };
      }

      const expiresAt = now + this.cfg.ACCEPTED_START_EXPIRY_MS;
      this.db
        .prepare(
          `UPDATE trades SET status = 'accepted', acceptor_id = ?, accepted_at = ?, expires_at = ? WHERE id = ?`,
        )
        .run(actorId, now, expiresAt, tradeId);

      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  declineFavor(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'pending') {
        return { ok: false, alreadyHandled: true, message: 'This favor was already handled.' };
      }
      if (trade.kind !== 'favor' || trade.acceptor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the target user can decline this favor.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(`UPDATE trades SET status = 'declined', expires_at = NULL, resolved_at = ? WHERE id = ?`)
        .run(now, tradeId);
      this.economy.unlockEscrowInTx(trade.requestor_id, trade.amount);
      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  cancelPending(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'pending') {
        return { ok: false, alreadyHandled: true, message: 'This request was already handled.' };
      }
      if (trade.requestor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the requestor can cancel a pending request.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(`UPDATE trades SET status = 'cancelled', expires_at = NULL, resolved_at = ? WHERE id = ?`)
        .run(now, tradeId);
      this.economy.unlockEscrowInTx(trade.requestor_id, trade.amount);
      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  switchToPublic(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || !NON_TERMINAL_TRADE_STATUSES.includes(trade.status)) {
        return { ok: false, alreadyHandled: true, message: 'This trade is already closed.' };
      }
      if (trade.requestor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the requestor can switch this favor to public.' };
      }
      if (trade.is_private === 0) {
        return { ok: false, alreadyHandled: true, message: 'This favor is already public.' };
      }
      this.db.prepare('UPDATE trades SET is_private = 0 WHERE id = ?').run(tradeId);
      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  confirmStart(
    tradeId: number,
    actorId: string,
  ): ActionResult<{ trade: TradeRow; bothConfirmed: boolean }> {
    return this.db.transaction((): ActionResult<{ trade: TradeRow; bothConfirmed: boolean }> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'accepted') {
        return { ok: false, alreadyHandled: true, message: 'This trade is not awaiting start confirmation.' };
      }
      const isReq = trade.requestor_id === actorId;
      const isAcc = trade.acceptor_id === actorId;
      if (!isReq && !isAcc) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the parties to this trade can confirm start.' };
      }
      if ((isReq && trade.requestor_confirmed_start === 1) || (isAcc && trade.acceptor_confirmed_start === 1)) {
        return { ok: false, alreadyHandled: true, message: 'You already confirmed start.' };
      }

      const reqConfirmed = isReq ? 1 : trade.requestor_confirmed_start;
      const accConfirmed = isAcc ? 1 : trade.acceptor_confirmed_start;
      const now = this.clock.now();

      if (reqConfirmed === 1 && accConfirmed === 1) {
        const expiresAt = now + this.cfg.STARTED_TIMEOUT_MS;
        this.db
          .prepare(
            `UPDATE trades
             SET requestor_confirmed_start = 1, acceptor_confirmed_start = 1,
                 status = 'started', started_at = ?, expires_at = ?
             WHERE id = ?`,
          )
          .run(now, expiresAt, tradeId);
        return { ok: true, data: { trade: this.getTrade(tradeId)!, bothConfirmed: true } };
      }

      this.db
        .prepare(
          `UPDATE trades SET requestor_confirmed_start = ?, acceptor_confirmed_start = ? WHERE id = ?`,
        )
        .run(reqConfirmed, accConfirmed, tradeId);

      return { ok: true, data: { trade: this.getTrade(tradeId)!, bothConfirmed: false } };
    })();
  }

  cancelPreStart(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'accepted') {
        return { ok: false, alreadyHandled: true, message: 'This trade was already handled.' };
      }
      if (trade.requestor_id !== actorId && trade.acceptor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the trade parties can cancel pre-start.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(
          `UPDATE trades SET status = 'cancelled_prestart', expires_at = NULL, resolved_at = ? WHERE id = ?`,
        )
        .run(now, tradeId);
      this.economy.unlockEscrowInTx(trade.requestor_id, trade.amount);
      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  markComplete(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'started') {
        return { ok: false, alreadyHandled: true, message: 'This trade is not in Started state.' };
      }
      if (trade.acceptor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the acceptor can mark this trade complete.' };
      }
      const now = this.clock.now();
      const expiresAt = now + this.cfg.COMPLETE_CONFIRM_MS;
      this.db
        .prepare(
          `UPDATE trades SET status = 'completion_pending', action_at = ?, expires_at = ? WHERE id = ?`,
        )
        .run(now, expiresAt, tradeId);

      const reminderDue = expiresAt - this.cfg.REMINDER_BEFORE_LONG_MS;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO reminders (target_type, target_id, user_id, kind, due_at, created_at)
           VALUES ('trade', ?, ?, 'completion_confirm', ?, ?)`,
        )
        .run(tradeId, trade.requestor_id, reminderDue, now);

      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  confirmComplete(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'completion_pending') {
        return { ok: false, alreadyHandled: true, message: 'This completion was already handled.' };
      }
      if (trade.requestor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the requestor can confirm completion.' };
      }
      if (!trade.acceptor_id) {
        return { ok: false, code: 'INVALID_STATE', message: 'Trade has no acceptor.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(
          `UPDATE trades SET status = 'completed', expires_at = NULL, resolved_at = ? WHERE id = ?`,
        )
        .run(now, tradeId);
      this.cancelReminderInTx(tradeId, 'completion_confirm');

      this.economy.settleEscrowTransferInTx(
        trade.requestor_id,
        trade.acceptor_id,
        trade.amount,
        'trade_transfer_out',
        'trade_transfer_in',
        'trade',
        String(tradeId),
        trade.season_id,
      );

      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  disputeCompletion(
    tradeId: number,
    actorId: string,
    eligibleVoterCount: number,
  ): ActionResult<{ trade: TradeRow; voteId: number }> {
    return this.db.transaction((): ActionResult<{ trade: TradeRow; voteId: number }> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'completion_pending') {
        return { ok: false, alreadyHandled: true, message: 'This completion was already handled.' };
      }
      if (trade.requestor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the requestor can dispute completion.' };
      }
      if (!trade.acceptor_id) {
        return { ok: false, code: 'INVALID_STATE', message: 'Trade has no acceptor.' };
      }
      if (eligibleVoterCount < this.cfg.VOTE_QUORUM) {
        return {
          ok: false,
          code: 'INSUFFICIENT_VOTERS',
          message: `Cannot open dispute vote: need at least ${this.cfg.VOTE_QUORUM} eligible voters (found ${eligibleVoterCount}).`,
        };
      }

      const now = this.clock.now();
      this.db
        .prepare(`UPDATE trades SET status = 'disputed', expires_at = NULL WHERE id = ?`)
        .run(tradeId);
      this.cancelReminderInTx(tradeId, 'completion_confirm');

      const excluded = JSON.stringify([trade.requestor_id, trade.acceptor_id]);
      const voteInfo = this.db
        .prepare(
          `INSERT INTO votes (season_id, vote_type, ref_id, proposer_id, beneficiary_id, reason, excluded_user_ids, status, channel_id, created_at, expires_at)
           VALUES (?, 'trade_dispute', ?, ?, NULL, NULL, ?, 'open', ?, ?, ?)`,
        )
        .run(
          trade.season_id,
          tradeId,
          actorId,
          excluded,
          trade.channel_id,
          now,
          now + this.cfg.VOTE_EXPIRY_MS,
        );

      return {
        ok: true,
        data: { trade: this.getTrade(tradeId)!, voteId: Number(voteInfo.lastInsertRowid) },
      };
    })();
  }

  claimFlake(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'started') {
        return { ok: false, alreadyHandled: true, message: 'This trade is not in Started state.' };
      }
      if (trade.requestor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the requestor can claim a flake.' };
      }
      if (!trade.acceptor_id) {
        return { ok: false, code: 'INVALID_STATE', message: 'Trade has no acceptor.' };
      }
      const now = this.clock.now();
      const expiresAt = now + this.cfg.FLAKE_RESPONSE_MS;
      this.db
        .prepare(
          `UPDATE trades SET status = 'flake_pending', action_at = ?, expires_at = ? WHERE id = ?`,
        )
        .run(now, expiresAt, tradeId);

      const reminderDue = expiresAt - this.cfg.REMINDER_BEFORE_SHORT_MS;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO reminders (target_type, target_id, user_id, kind, due_at, created_at)
           VALUES ('trade', ?, ?, 'flake_response', ?, ?)`,
        )
        .run(tradeId, trade.acceptor_id, reminderDue, now);

      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }

  acceptFlake(
    tradeId: number,
    actorId: string,
  ): ActionResult<{ trade: TradeRow; penalty: FlakePenaltyResult }> {
    return this.db.transaction(
      (): ActionResult<{ trade: TradeRow; penalty: FlakePenaltyResult }> => {
        const trade = this.getTrade(tradeId);
        if (!trade || trade.status !== 'flake_pending') {
          return { ok: false, alreadyHandled: true, message: 'This flake claim was already handled.' };
        }
        if (trade.acceptor_id !== actorId) {
          return { ok: false, code: 'FORBIDDEN', message: 'Only the acceptor can accept a flake claim.' };
        }
        const now = this.clock.now();
        this.db
          .prepare(
            `UPDATE trades SET status = 'flaked', expires_at = NULL, resolved_at = ? WHERE id = ?`,
          )
          .run(now, tradeId);
        this.cancelReminderInTx(tradeId, 'flake_response');

        this.economy.unlockEscrowInTx(trade.requestor_id, trade.amount);
        const penalty = this.economy.applyFlakePenaltyInTx(
          trade.acceptor_id,
          trade.requestor_id,
          tradeId,
          trade.season_id,
        );

        return { ok: true, data: { trade: this.getTrade(tradeId)!, penalty } };
      },
    )();
  }

  contestFlake(
    tradeId: number,
    actorId: string,
    eligibleVoterCount: number,
  ): ActionResult<{ trade: TradeRow; voteId: number }> {
    return this.db.transaction((): ActionResult<{ trade: TradeRow; voteId: number }> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'flake_pending') {
        return { ok: false, alreadyHandled: true, message: 'This flake claim was already handled.' };
      }
      if (trade.acceptor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the acceptor can contest a flake claim.' };
      }
      if (eligibleVoterCount < this.cfg.VOTE_QUORUM) {
        return {
          ok: false,
          code: 'INSUFFICIENT_VOTERS',
          message: `Cannot open dispute vote: need at least ${this.cfg.VOTE_QUORUM} eligible voters (found ${eligibleVoterCount}).`,
        };
      }
      const now = this.clock.now();
      this.db
        .prepare(`UPDATE trades SET status = 'disputed', expires_at = NULL WHERE id = ?`)
        .run(tradeId);
      this.cancelReminderInTx(tradeId, 'flake_response');

      const excluded = JSON.stringify([trade.requestor_id, trade.acceptor_id]);
      const voteInfo = this.db
        .prepare(
          `INSERT INTO votes (season_id, vote_type, ref_id, proposer_id, beneficiary_id, reason, excluded_user_ids, status, channel_id, created_at, expires_at)
           VALUES (?, 'trade_dispute', ?, ?, NULL, NULL, ?, 'open', ?, ?, ?)`,
        )
        .run(
          trade.season_id,
          tradeId,
          actorId,
          excluded,
          trade.channel_id,
          now,
          now + this.cfg.VOTE_EXPIRY_MS,
        );

      return {
        ok: true,
        data: { trade: this.getTrade(tradeId)!, voteId: Number(voteInfo.lastInsertRowid) },
      };
    })();
  }

  cancelAfterStart(tradeId: number, actorId: string): ActionResult<TradeRow> {
    return this.db.transaction((): ActionResult<TradeRow> => {
      const trade = this.getTrade(tradeId);
      if (!trade || trade.status !== 'started') {
        return { ok: false, alreadyHandled: true, message: 'This trade is not in Started state.' };
      }
      if (trade.requestor_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the requestor can cancel after start.' };
      }
      if (!trade.acceptor_id) {
        return { ok: false, code: 'INVALID_STATE', message: 'Trade has no acceptor.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(
          `UPDATE trades SET status = 'cancelled_after_start', expires_at = NULL, resolved_at = ? WHERE id = ?`,
        )
        .run(now, tradeId);

      // Requestor cancels after start -> acceptor is paid in full.
      this.economy.settleEscrowTransferInTx(
        trade.requestor_id,
        trade.acceptor_id,
        trade.amount,
        'trade_transfer_out',
        'trade_transfer_in',
        'trade',
        String(tradeId),
        trade.season_id,
      );

      return { ok: true, data: this.getTrade(tradeId)! };
    })();
  }
}
