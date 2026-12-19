import { ECONOMY, EconomyConfig } from '../config.js';
import { DB, getCurrentSeasonId } from '../db/database.js';
import { Clock, systemClock } from '../time.js';
import { EconomyError, EconomyService, isLockedOut } from './economy.js';
import { ActionResult } from './trades.js';

export type WagerStatus =
  | 'posted'
  | 'active'
  | 'winner_reported'
  | 'disputed'
  | 'completed'
  | 'auto_completed'
  | 'resolved_completed'
  | 'declined'
  | 'cancelled'
  | 'expired'
  | 'void';

export const NON_TERMINAL_WAGER_STATUSES: readonly WagerStatus[] = [
  'posted',
  'active',
  'winner_reported',
  'disputed',
];

export interface WagerRow {
  id: number;
  season_id: number;
  creator_id: string;
  opponent_id: string;
  amount: number;
  description: string;
  status: WagerStatus;
  reported_winner_id: string | null;
  reported_by_id: string | null;
  winner_id: string | null;
  channel_id: string | null;
  message_id: string | null;
  created_at: number;
  accepted_at: number | null;
  reported_at: number | null;
  expires_at: number | null;
  resolved_at: number | null;
}

export class WagerService {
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

  getWager(wagerId: number): WagerRow | undefined {
    return this.db.prepare('SELECT * FROM wagers WHERE id = ?').get(wagerId) as
      | WagerRow
      | undefined;
  }

  setMessageId(wagerId: number, channelId: string, messageId: string): void {
    this.db
      .prepare('UPDATE wagers SET channel_id = ?, message_id = ? WHERE id = ?')
      .run(channelId, messageId, wagerId);
  }

  listOpenWagersForUser(userId: string): WagerRow[] {
    return this.db
      .prepare(
        `SELECT * FROM wagers
         WHERE status IN ('posted', 'active', 'winner_reported', 'disputed')
           AND (creator_id = ? OR opponent_id = ?)
         ORDER BY created_at DESC`,
      )
      .all(userId, userId) as WagerRow[];
  }

  listNonTerminalWagers(): WagerRow[] {
    return this.db
      .prepare(
        `SELECT * FROM wagers
         WHERE status IN ('posted', 'active', 'winner_reported', 'disputed')
         ORDER BY id ASC`,
      )
      .all() as WagerRow[];
  }

  private cancelReminderInTx(wagerId: number): void {
    const now = this.clock.now();
    this.db
      .prepare(
        `UPDATE reminders SET cancelled_at = ?
         WHERE target_type = 'wager' AND target_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`,
      )
      .run(now, wagerId);
  }

  createWager(params: {
    creatorId: string;
    opponentId: string;
    amount: number;
    description: string;
    channelId?: string;
  }): ActionResult<WagerRow> {
    const { creatorId, opponentId, amount, description, channelId } = params;
    const trimmed = description.trim();
    if (creatorId === opponentId) {
      return { ok: false, code: 'SELF_TARGET', message: 'You cannot wager against yourself.' };
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return { ok: false, code: 'INVALID_AMOUNT', message: 'Wager amount must be a positive whole number.' };
    }
    if (!trimmed) {
      return { ok: false, code: 'EMPTY_DESCRIPTION', message: 'Description cannot be empty.' };
    }

    try {
      const wager = this.db.transaction(() => {
        const now = this.clock.now();
        const seasonId = getCurrentSeasonId(this.db);
        this.economy.ensureUserInTx(creatorId);
        this.economy.ensureUserInTx(opponentId);
        this.economy.lockEscrowInTx(creatorId, amount);

        const expiresAt = now + this.cfg.WAGER_POSTED_EXPIRY_MS;
        const info = this.db
          .prepare(
            `INSERT INTO wagers (season_id, creator_id, opponent_id, amount, description, status, channel_id, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?)`,
          )
          .run(seasonId, creatorId, opponentId, amount, trimmed, channelId ?? null, now, expiresAt);

        return this.getWager(Number(info.lastInsertRowid))!;
      })();

      return { ok: true, data: wager };
    } catch (err) {
      if (err instanceof EconomyError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  acceptWager(wagerId: number, actorId: string): ActionResult<WagerRow> {
    try {
      return this.db.transaction((): ActionResult<WagerRow> => {
        const wager = this.getWager(wagerId);
        if (!wager || wager.status !== 'posted') {
          return { ok: false, alreadyHandled: true, message: 'This wager was already handled.' };
        }
        if (wager.opponent_id !== actorId) {
          return { ok: false, code: 'FORBIDDEN', message: 'Only the challenged opponent can accept this wager.' };
        }
        const now = this.clock.now();
        const opponent = this.economy.ensureUserInTx(actorId);
        if (isLockedOut(opponent, now)) {
          return {
            ok: false,
            code: 'LOCKED_OUT',
            message: 'You are currently locked out from accepting wagers.',
          };
        }

        this.economy.lockEscrowInTx(actorId, wager.amount);

        this.db
          .prepare(
            `UPDATE wagers SET status = 'active', accepted_at = ?, expires_at = NULL WHERE id = ?`,
          )
          .run(now, wagerId);

        return { ok: true, data: this.getWager(wagerId)! };
      })();
    } catch (err) {
      if (err instanceof EconomyError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  declineWager(wagerId: number, actorId: string): ActionResult<WagerRow> {
    return this.db.transaction((): ActionResult<WagerRow> => {
      const wager = this.getWager(wagerId);
      if (!wager || wager.status !== 'posted') {
        return { ok: false, alreadyHandled: true, message: 'This wager was already handled.' };
      }
      if (wager.opponent_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the opponent can decline this wager.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(`UPDATE wagers SET status = 'declined', expires_at = NULL, resolved_at = ? WHERE id = ?`)
        .run(now, wagerId);
      this.economy.unlockEscrowInTx(wager.creator_id, wager.amount);
      return { ok: true, data: this.getWager(wagerId)! };
    })();
  }

  cancelWager(wagerId: number, actorId: string): ActionResult<WagerRow> {
    return this.db.transaction((): ActionResult<WagerRow> => {
      const wager = this.getWager(wagerId);
      if (!wager || wager.status !== 'posted') {
        return { ok: false, alreadyHandled: true, message: 'This wager was already handled.' };
      }
      if (wager.creator_id !== actorId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only the creator can cancel a posted wager.' };
      }
      const now = this.clock.now();
      this.db
        .prepare(`UPDATE wagers SET status = 'cancelled', expires_at = NULL, resolved_at = ? WHERE id = ?`)
        .run(now, wagerId);
      this.economy.unlockEscrowInTx(wager.creator_id, wager.amount);
      return { ok: true, data: this.getWager(wagerId)! };
    })();
  }

  reportWinner(wagerId: number, actorId: string, claimedWinnerId: string): ActionResult<WagerRow> {
    return this.db.transaction((): ActionResult<WagerRow> => {
      const wager = this.getWager(wagerId);
      if (!wager || wager.status !== 'active') {
        return { ok: false, alreadyHandled: true, message: 'This wager is not awaiting a winner report.' };
      }
      if (actorId !== wager.creator_id && actorId !== wager.opponent_id) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only wager participants can report a winner.' };
      }
      if (claimedWinnerId !== wager.creator_id && claimedWinnerId !== wager.opponent_id) {
        return { ok: false, code: 'INVALID_WINNER', message: 'Winner must be one of the two wager parties.' };
      }
      const now = this.clock.now();
      const expiresAt = now + this.cfg.WAGER_CONFIRM_MS;
      const otherPartyId = actorId === wager.creator_id ? wager.opponent_id : wager.creator_id;

      this.db
        .prepare(
          `UPDATE wagers
           SET status = 'winner_reported', reported_winner_id = ?, reported_by_id = ?, reported_at = ?, expires_at = ?
           WHERE id = ?`,
        )
        .run(claimedWinnerId, actorId, now, expiresAt, wagerId);

      const reminderDue = expiresAt - this.cfg.REMINDER_BEFORE_LONG_MS;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO reminders (target_type, target_id, user_id, kind, due_at, created_at)
           VALUES ('wager', ?, ?, 'wager_confirm', ?, ?)`,
        )
        .run(wagerId, otherPartyId, reminderDue, now);

      return { ok: true, data: this.getWager(wagerId)! };
    })();
  }

  settleWinnerInTx(
    wager: WagerRow,
    winnerId: string,
    finalStatus: 'completed' | 'auto_completed' | 'resolved_completed',
  ): WagerRow {
    const now = this.clock.now();
    const loserId = winnerId === wager.creator_id ? wager.opponent_id : wager.creator_id;

    this.db
      .prepare(
        `UPDATE wagers SET status = ?, winner_id = ?, expires_at = NULL, resolved_at = ? WHERE id = ?`,
      )
      .run(finalStatus, winnerId, now, wager.id);
    this.cancelReminderInTx(wager.id);

    // Winner's own stake is unlocked; loser's locked stake transfers to winner (winner takes both stakes).
    this.economy.unlockEscrowInTx(winnerId, wager.amount);
    this.economy.settleEscrowTransferInTx(
      loserId,
      winnerId,
      wager.amount,
      'wager_transfer_out',
      'wager_transfer_in',
      'wager',
      String(wager.id),
      wager.season_id,
    );

    return this.getWager(wager.id)!;
  }

  confirmWinner(wagerId: number, actorId: string): ActionResult<WagerRow> {
    return this.db.transaction((): ActionResult<WagerRow> => {
      const wager = this.getWager(wagerId);
      if (!wager || wager.status !== 'winner_reported') {
        return { ok: false, alreadyHandled: true, message: 'This wager report was already handled.' };
      }
      if (actorId !== wager.creator_id && actorId !== wager.opponent_id) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only wager participants can confirm.' };
      }
      if (actorId === wager.reported_by_id) {
        return { ok: false, code: 'FORBIDDEN', message: 'The other party must confirm or contest your report.' };
      }
      if (!wager.reported_winner_id) {
        return { ok: false, code: 'INVALID_STATE', message: 'No winner was reported.' };
      }

      const settled = this.settleWinnerInTx(wager, wager.reported_winner_id, 'completed');
      return { ok: true, data: settled };
    })();
  }

  contestWinner(
    wagerId: number,
    actorId: string,
    eligibleVoterCount: number,
  ): ActionResult<{ wager: WagerRow; voteId: number }> {
    return this.db.transaction((): ActionResult<{ wager: WagerRow; voteId: number }> => {
      const wager = this.getWager(wagerId);
      if (!wager || wager.status !== 'winner_reported') {
        return { ok: false, alreadyHandled: true, message: 'This wager report was already handled.' };
      }
      if (actorId !== wager.creator_id && actorId !== wager.opponent_id) {
        return { ok: false, code: 'FORBIDDEN', message: 'Only wager participants can contest.' };
      }
      if (actorId === wager.reported_by_id) {
        return { ok: false, code: 'FORBIDDEN', message: 'You cannot contest your own report.' };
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
        .prepare(`UPDATE wagers SET status = 'disputed', expires_at = NULL WHERE id = ?`)
        .run(wagerId);
      this.cancelReminderInTx(wagerId);

      const excluded = JSON.stringify([wager.creator_id, wager.opponent_id]);
      const voteInfo = this.db
        .prepare(
          `INSERT INTO votes (season_id, vote_type, ref_id, proposer_id, beneficiary_id, reason, excluded_user_ids, status, channel_id, created_at, expires_at)
           VALUES (?, 'wager_dispute', ?, ?, NULL, NULL, ?, 'open', ?, ?, ?)`,
        )
        .run(
          wager.season_id,
          wagerId,
          actorId,
          excluded,
          wager.channel_id,
          now,
          now + this.cfg.VOTE_EXPIRY_MS,
        );

      return {
        ok: true,
        data: { wager: this.getWager(wagerId)!, voteId: Number(voteInfo.lastInsertRowid) },
      };
    })();
  }
}
