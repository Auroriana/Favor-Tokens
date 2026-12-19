import { ECONOMY, EconomyConfig } from '../config.js';
import { DB, getCurrentSeasonId } from '../db/database.js';
import { Clock, systemClock } from '../time.js';
import { EconomyService, FlakePenaltyResult } from './economy.js';
import { ActionResult, TradeRow } from './trades.js';
import { WagerRow, WagerService } from './wagers.js';

export type VoteType = 'bonus' | 'trade_dispute' | 'wager_dispute';
export type VoteStatus = 'open' | 'passed' | 'failed' | 'skipped_cap' | 'void';

export interface VoteRow {
  id: number;
  season_id: number;
  vote_type: VoteType;
  ref_id: number | null;
  proposer_id: string;
  beneficiary_id: string | null;
  reason: string | null;
  excluded_user_ids: string;
  status: VoteStatus;
  outcome: string | null;
  channel_id: string | null;
  message_id: string | null;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

export interface VoteResolutionEvent {
  vote: VoteRow;
  counts: Record<string, number>;
  totalVotes: number;
  trade?: TradeRow;
  wager?: WagerRow;
  flakePenalty?: FlakePenaltyResult;
}

const VALID_CHOICES: Record<VoteType, readonly string[]> = {
  bonus: ['yes', 'no'],
  trade_dispute: ['completed', 'flaked', 'void'],
  wager_dispute: ['creator_wins', 'opponent_wins', 'void'],
};

export class VoteService {
  private readonly db: DB;
  private readonly economy: EconomyService;
  private readonly wagers: WagerService;
  private readonly clock: Clock;
  private readonly cfg: EconomyConfig;

  constructor(
    db: DB,
    economy: EconomyService,
    wagers: WagerService,
    clock: Clock = systemClock,
    cfg: EconomyConfig = ECONOMY,
  ) {
    this.db = db;
    this.economy = economy;
    this.wagers = wagers;
    this.clock = clock;
    this.cfg = cfg;
  }

  getVote(voteId: number): VoteRow | undefined {
    return this.db.prepare('SELECT * FROM votes WHERE id = ?').get(voteId) as VoteRow | undefined;
  }

  setMessageId(voteId: number, channelId: string, messageId: string): void {
    this.db
      .prepare('UPDATE votes SET channel_id = ?, message_id = ? WHERE id = ?')
      .run(channelId, messageId, voteId);
  }

  listOpenVotes(): VoteRow[] {
    return this.db.prepare(`SELECT * FROM votes WHERE status = 'open' ORDER BY id ASC`).all() as VoteRow[];
  }

  getExcludedUsers(vote: VoteRow): string[] {
    try {
      const parsed = JSON.parse(vote.excluded_user_ids);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }

  getVoteCounts(voteId: number): { counts: Record<string, number>; total: number } {
    const rows = this.db
      .prepare('SELECT choice, COUNT(*) AS cnt FROM vote_ballots WHERE vote_id = ? GROUP BY choice')
      .all(voteId) as Array<{ choice: string; cnt: number }>;
    const counts: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      counts[r.choice] = r.cnt;
      total += r.cnt;
    }
    return { counts, total };
  }

  createBonusVote(params: {
    proposerId: string;
    beneficiaryId: string;
    reason: string;
    eligibleVoterCount: number;
    channelId?: string;
  }): ActionResult<VoteRow> {
    const { proposerId, beneficiaryId, reason, eligibleVoterCount, channelId } = params;
    const trimmed = reason.trim();
    if (proposerId === beneficiaryId) {
      return { ok: false, code: 'SELF_TARGET', message: 'You cannot propose a Group Bonus for yourself.' };
    }
    if (!trimmed) {
      return { ok: false, code: 'EMPTY_REASON', message: 'Please provide a reason for the Group Bonus.' };
    }
    if (eligibleVoterCount < this.cfg.VOTE_QUORUM) {
      return {
        ok: false,
        code: 'INSUFFICIENT_VOTERS',
        message: `Cannot open vote: need at least ${this.cfg.VOTE_QUORUM} eligible voters excluding involved parties (found ${eligibleVoterCount}).`,
      };
    }

    return this.db.transaction((): ActionResult<VoteRow> => {
      const now = this.clock.now();
      const seasonId = getCurrentSeasonId(this.db);
      this.economy.ensureUserInTx(proposerId);
      this.economy.ensureUserInTx(beneficiaryId);

      const eligibility = this.economy.checkBonusEligibility(beneficiaryId, now);
      if (!eligibility.eligible) {
        if (eligibility.reason === 'soft_cap') {
          return {
            ok: false,
            code: 'SOFT_CAP',
            message: `Skipped: beneficiary already has ${eligibility.currentBalance} tokens (soft cap is ${this.cfg.SOFT_CAP}).`,
          };
        }
        if (eligibility.reason === 'monthly_cap') {
          return {
            ok: false,
            code: 'MONTHLY_CAP',
            message: `Skipped: beneficiary has already received ${eligibility.monthlyCount}/${this.cfg.BONUS_MONTHLY_CAP} Group Bonuses this month.`,
          };
        }
        return { ok: false, code: 'INELIGIBLE', message: 'Beneficiary is not eligible for a Group Bonus.' };
      }

      const excluded = JSON.stringify([proposerId, beneficiaryId]);
      const info = this.db
        .prepare(
          `INSERT INTO votes (season_id, vote_type, ref_id, proposer_id, beneficiary_id, reason, excluded_user_ids, status, channel_id, created_at, expires_at)
           VALUES (?, 'bonus', NULL, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        )
        .run(
          seasonId,
          proposerId,
          beneficiaryId,
          trimmed,
          excluded,
          channelId ?? null,
          now,
          now + this.cfg.VOTE_EXPIRY_MS,
        );

      return { ok: true, data: this.getVote(Number(info.lastInsertRowid))! };
    })();
  }

  castBallot(
    voteId: number,
    voterId: string,
    choice: string,
  ): ActionResult<{ vote: VoteRow; counts: Record<string, number>; total: number; changed: boolean }> {
    return this.db.transaction(
      (): ActionResult<{ vote: VoteRow; counts: Record<string, number>; total: number; changed: boolean }> => {
        const vote = this.getVote(voteId);
        if (!vote) {
          return { ok: false, alreadyHandled: true, message: 'Vote not found.' };
        }
        const now = this.clock.now();
        if (vote.status !== 'open' || vote.expires_at <= now) {
          return { ok: false, alreadyHandled: true, message: 'This vote has already closed.' };
        }
        const excluded = this.getExcludedUsers(vote);
        if (excluded.includes(voterId)) {
          return {
            ok: false,
            code: 'INELIGIBLE_VOTER',
            message: 'You are involved in this item and cannot vote on it.',
          };
        }
        if (!VALID_CHOICES[vote.vote_type].includes(choice)) {
          return { ok: false, code: 'INVALID_CHOICE', message: 'Invalid vote choice.' };
        }

        const existing = this.db
          .prepare('SELECT choice FROM vote_ballots WHERE vote_id = ? AND voter_id = ?')
          .get(voteId, voterId) as { choice: string } | undefined;

        this.db
          .prepare(
            `INSERT INTO vote_ballots (vote_id, voter_id, choice, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(vote_id, voter_id) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at`,
          )
          .run(voteId, voterId, choice, now, now);

        const { counts, total } = this.getVoteCounts(voteId);
        return {
          ok: true,
          data: {
            vote,
            counts,
            total,
            changed: existing !== undefined && existing.choice !== choice,
          },
        };
      },
    )();
  }

  resolveExpiredVotes(): VoteResolutionEvent[] {
    const now = this.clock.now();
    const expiredIds = this.db
      .prepare(`SELECT id FROM votes WHERE status = 'open' AND expires_at <= ? ORDER BY id ASC`)
      .all(now) as Array<{ id: number }>;

    const events: VoteResolutionEvent[] = [];
    for (const { id } of expiredIds) {
      const ev = this.resolveSingleVote(id);
      if (ev) events.push(ev);
    }
    return events;
  }

  private resolveSingleVote(voteId: number): VoteResolutionEvent | null {
    return this.db.transaction((): VoteResolutionEvent | null => {
      const now = this.clock.now();
      const vote = this.getVote(voteId);
      if (!vote || vote.status !== 'open' || vote.expires_at > now) {
        return null;
      }

      const { counts, total } = this.getVoteCounts(voteId);

      if (vote.vote_type === 'bonus') {
        const yes = counts['yes'] ?? 0;
        const no = counts['no'] ?? 0;

        if (total < this.cfg.VOTE_QUORUM) {
          this.db
            .prepare(`UPDATE votes SET status = 'failed', outcome = 'no_quorum', resolved_at = ? WHERE id = ?`)
            .run(now, voteId);
          return { vote: this.getVote(voteId)!, counts, totalVotes: total };
        }
        if (yes <= no) {
          const outcome = yes === no ? 'tie' : 'no';
          this.db
            .prepare(`UPDATE votes SET status = 'failed', outcome = ?, resolved_at = ? WHERE id = ?`)
            .run(outcome, now, voteId);
          return { vote: this.getVote(voteId)!, counts, totalVotes: total };
        }

        // Strict majority yes + quorum met -> re-check soft cap and monthly cap at resolution!
        const eligibility = this.economy.mintBonusInTx(
          vote.beneficiary_id!,
          voteId,
          vote.season_id,
        );
        if (!eligibility.eligible) {
          this.db
            .prepare(`UPDATE votes SET status = 'skipped_cap', outcome = ?, resolved_at = ? WHERE id = ?`)
            .run(eligibility.reason ?? 'ineligible', now, voteId);
          return { vote: this.getVote(voteId)!, counts, totalVotes: total };
        }

        this.db
          .prepare(`UPDATE votes SET status = 'passed', outcome = 'yes', resolved_at = ? WHERE id = ?`)
          .run(now, voteId);
        return { vote: this.getVote(voteId)!, counts, totalVotes: total };
      }

      if (vote.vote_type === 'trade_dispute') {
        const trade = this.db
          .prepare('SELECT * FROM trades WHERE id = ?')
          .get(vote.ref_id) as TradeRow | undefined;

        if (!trade || trade.status !== 'disputed') {
          this.db
            .prepare(`UPDATE votes SET status = 'void', outcome = 'trade_already_closed', resolved_at = ? WHERE id = ?`)
            .run(now, voteId);
          return { vote: this.getVote(voteId)!, counts, totalVotes: total, trade };
        }

        const winner = this.pickUniquePlurality(['completed', 'flaked', 'void'], counts, total);

        if (winner === 'completed' && trade.acceptor_id) {
          this.db
            .prepare(`UPDATE trades SET status = 'resolved_completed', resolved_at = ? WHERE id = ?`)
            .run(now, trade.id);
          this.economy.settleEscrowTransferInTx(
            trade.requestor_id,
            trade.acceptor_id,
            trade.amount,
            'trade_transfer_out',
            'trade_transfer_in',
            'trade',
            String(trade.id),
            trade.season_id,
          );
          this.db
            .prepare(`UPDATE votes SET status = 'passed', outcome = 'completed', resolved_at = ? WHERE id = ?`)
            .run(now, voteId);
          const updatedTrade = this.db
            .prepare('SELECT * FROM trades WHERE id = ?')
            .get(trade.id) as TradeRow;
          return { vote: this.getVote(voteId)!, counts, totalVotes: total, trade: updatedTrade };
        }

        if (winner === 'flaked' && trade.acceptor_id) {
          this.db
            .prepare(`UPDATE trades SET status = 'resolved_flaked', resolved_at = ? WHERE id = ?`)
            .run(now, trade.id);
          this.economy.unlockEscrowInTx(trade.requestor_id, trade.amount);
          const penalty = this.economy.applyFlakePenaltyInTx(
            trade.acceptor_id,
            trade.requestor_id,
            trade.id,
            trade.season_id,
          );
          this.db
            .prepare(`UPDATE votes SET status = 'passed', outcome = 'flaked', resolved_at = ? WHERE id = ?`)
            .run(now, voteId);
          const updatedTrade = this.db
            .prepare('SELECT * FROM trades WHERE id = ?')
            .get(trade.id) as TradeRow;
          return {
            vote: this.getVote(voteId)!,
            counts,
            totalVotes: total,
            trade: updatedTrade,
            flakePenalty: penalty,
          };
        }

        // Void (explicit void vote, tie, or no quorum)
        const outcome = total < this.cfg.VOTE_QUORUM ? 'no_quorum' : winner === 'void' ? 'void' : 'tie';
        this.db
          .prepare(`UPDATE trades SET status = 'void', resolved_at = ? WHERE id = ?`)
          .run(now, trade.id);
        this.economy.unlockEscrowInTx(trade.requestor_id, trade.amount);
        this.db
          .prepare(`UPDATE votes SET status = 'void', outcome = ?, resolved_at = ? WHERE id = ?`)
          .run(outcome, now, voteId);
        const updatedTrade = this.db
          .prepare('SELECT * FROM trades WHERE id = ?')
          .get(trade.id) as TradeRow;
        return { vote: this.getVote(voteId)!, counts, totalVotes: total, trade: updatedTrade };
      }

      // wager_dispute
      const wager = this.wagers.getWager(vote.ref_id!);
      if (!wager || wager.status !== 'disputed') {
        this.db
          .prepare(`UPDATE votes SET status = 'void', outcome = 'wager_already_closed', resolved_at = ? WHERE id = ?`)
          .run(now, voteId);
        return { vote: this.getVote(voteId)!, counts, totalVotes: total, wager };
      }

      const winnerChoice = this.pickUniquePlurality(
        ['creator_wins', 'opponent_wins', 'void'],
        counts,
        total,
      );

      if (winnerChoice === 'creator_wins' || winnerChoice === 'opponent_wins') {
        const winnerId = winnerChoice === 'creator_wins' ? wager.creator_id : wager.opponent_id;
        const settledWager = this.wagers.settleWinnerInTx(wager, winnerId, 'resolved_completed');
        this.db
          .prepare(`UPDATE votes SET status = 'passed', outcome = ?, resolved_at = ? WHERE id = ?`)
          .run(winnerChoice, now, voteId);
        return { vote: this.getVote(voteId)!, counts, totalVotes: total, wager: settledWager };
      }

      const outcome =
        total < this.cfg.VOTE_QUORUM ? 'no_quorum' : winnerChoice === 'void' ? 'void' : 'tie';
      this.db
        .prepare(`UPDATE wagers SET status = 'void', expires_at = NULL, resolved_at = ? WHERE id = ?`)
        .run(now, wager.id);
      this.economy.unlockEscrowInTx(wager.creator_id, wager.amount);
      this.economy.unlockEscrowInTx(wager.opponent_id, wager.amount);
      this.db
        .prepare(`UPDATE votes SET status = 'void', outcome = ?, resolved_at = ? WHERE id = ?`)
        .run(outcome, now, voteId);
      return {
        vote: this.getVote(voteId)!,
        counts,
        totalVotes: total,
        wager: this.wagers.getWager(wager.id)!,
      };
    })();
  }

  private pickUniquePlurality(
    options: readonly string[],
    counts: Record<string, number>,
    total: number,
  ): string | null {
    if (total < this.cfg.VOTE_QUORUM) return null;
    let bestOption: string | null = null;
    let bestCount = -1;
    let tied = false;

    for (const opt of options) {
      const c = counts[opt] ?? 0;
      if (c > bestCount) {
        bestCount = c;
        bestOption = opt;
        tied = false;
      } else if (c === bestCount) {
        tied = true;
      }
    }

    if (tied || bestCount <= 0) return null;
    return bestOption;
  }
}
