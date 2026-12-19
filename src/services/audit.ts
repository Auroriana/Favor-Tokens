import { DB, getCurrentSeasonId } from '../db/database.js';
import { getManilaWeekKey } from '../time.js';
import { ConsistencyReport, EconomyService } from './economy.js';
import { unorderedPairKey } from './leaderboard.js';

export interface ReciprocalPairFlag {
  userA: string;
  userB: string;
  aToBCount: number;
  bToACount: number;
  tokensAToB: number;
  tokensBToA: number;
  netTransfer: number;
  isNetZero: boolean;
}

export interface UnusualTitleFlag {
  kind: 'high_capped_ratio' | 'rapid_completion' | 'reciprocal_bonus_nomination';
  detail: string;
}

export interface TelemetrySummary {
  seasonId: number;
  tradeCounts: Record<string, number>;
  wagerCounts: Record<string, number>;
  perkBurnsTotal: number;
  bonusMintsTotal: number;
  avgTimeToAcceptMs: number | null;
  disputeRate: number;
  dailySnapshotDays: number;
}

export interface AdminAuditReport {
  seasonId: number;
  consistency: ConsistencyReport;
  reciprocalPairs: ReciprocalPairFlag[];
  unusualTitleActivity: UnusualTitleFlag[];
  telemetry: TelemetrySummary;
}

const RAPID_COMPLETION_THRESHOLD_MS = 5 * 60 * 1000;

export class AuditService {
  private readonly db: DB;
  private readonly economy: EconomyService;

  constructor(db: DB, economy: EconomyService) {
    this.db = db;
    this.economy = economy;
  }

  runAudit(seasonId: number = getCurrentSeasonId(this.db)): AdminAuditReport {
    const consistency = this.economy.verifyConsistency();

    const completedTrades = this.db
      .prepare(
        `SELECT id, requestor_id, acceptor_id, amount, started_at, action_at, resolved_at
         FROM trades
         WHERE season_id = ?
           AND status IN ('completed', 'auto_completed', 'resolved_completed')
           AND acceptor_id IS NOT NULL
           AND resolved_at IS NOT NULL
         ORDER BY resolved_at ASC, id ASC`,
      )
      .all(seasonId) as Array<{
      id: number;
      requestor_id: string;
      acceptor_id: string;
      amount: number;
      started_at: number | null;
      action_at: number | null;
      resolved_at: number;
    }>;

    // 1. Reciprocal / net-zero pairs
    const pairStats = new Map<
      string,
      {
        userA: string;
        userB: string;
        aToBCount: number;
        bToACount: number;
        tokensAToB: number;
        tokensBToA: number;
      }
    >();

    const seenPairWeek = new Set<string>();
    const userRawCount = new Map<string, number>();
    const userDroppedCount = new Map<string, number>();
    let rapidCount = 0;

    for (const t of completedTrades) {
      const [userA, userB] =
        t.requestor_id < t.acceptor_id
          ? [t.requestor_id, t.acceptor_id]
          : [t.acceptor_id, t.requestor_id];
      const key = `${userA}:${userB}`;
      let p = pairStats.get(key);
      if (!p) {
        p = { userA, userB, aToBCount: 0, bToACount: 0, tokensAToB: 0, tokensBToA: 0 };
        pairStats.set(key, p);
      }
      if (t.requestor_id === userA) {
        p.aToBCount += 1;
        p.tokensAToB += t.amount;
      } else {
        p.bToACount += 1;
        p.tokensBToA += t.amount;
      }

      // Track pair-capped drops per acceptor
      userRawCount.set(t.acceptor_id, (userRawCount.get(t.acceptor_id) ?? 0) + 1);
      const pwKey = `${getManilaWeekKey(t.resolved_at)}|${unorderedPairKey(t.requestor_id, t.acceptor_id)}`;
      if (seenPairWeek.has(pwKey)) {
        userDroppedCount.set(t.acceptor_id, (userDroppedCount.get(t.acceptor_id) ?? 0) + 1);
      } else {
        seenPairWeek.add(pwKey);
      }

      // Track rapid start -> complete cycles (< 5 minutes)
      if (t.started_at !== null && t.action_at !== null && t.action_at - t.started_at < RAPID_COMPLETION_THRESHOLD_MS) {
        rapidCount += 1;
      }
    }

    const reciprocalPairs: ReciprocalPairFlag[] = [];
    for (const p of pairStats.values()) {
      if (p.aToBCount > 0 && p.bToACount > 0) {
        const netTransfer = Math.abs(p.tokensAToB - p.tokensBToA);
        reciprocalPairs.push({
          ...p,
          netTransfer,
          isNetZero: netTransfer === 0,
        });
      }
    }
    reciprocalPairs.sort((a, b) => Number(b.isNetZero) - Number(a.isNetZero) || a.netTransfer - b.netTransfer);

    // 2. Unusual title activity
    const unusualTitleActivity: UnusualTitleFlag[] = [];
    for (const [uid, dropped] of userDroppedCount.entries()) {
      const raw = userRawCount.get(uid) ?? dropped;
      if (dropped >= 2) {
        unusualTitleActivity.push({
          kind: 'high_capped_ratio',
          detail: `<@${uid}> had ${dropped}/${raw} completed favor(s) dropped by the weekly pair cap.`,
        });
      }
    }
    if (rapidCount >= 2) {
      unusualTitleActivity.push({
        kind: 'rapid_completion',
        detail: `${rapidCount} completed trade(s) moved from Started to Complete in under 5 minutes.`,
      });
    }

    // Check reciprocal bonus nominations in this season
    const bonusPairs = this.db
      .prepare(
        `SELECT DISTINCT proposer_id, beneficiary_id FROM votes
         WHERE season_id = ? AND vote_type = 'bonus' AND beneficiary_id IS NOT NULL`,
      )
      .all(seasonId) as Array<{ proposer_id: string; beneficiary_id: string }>;

    const bonusSet = new Set(bonusPairs.map((b) => `${b.proposer_id}->${b.beneficiary_id}`));
    const reportedBonusRecip = new Set<string>();
    for (const b of bonusPairs) {
      const reverse = `${b.beneficiary_id}->${b.proposer_id}`;
      const pair = unorderedPairKey(b.proposer_id, b.beneficiary_id);
      if (bonusSet.has(reverse) && !reportedBonusRecip.has(pair)) {
        reportedBonusRecip.add(pair);
        unusualTitleActivity.push({
          kind: 'reciprocal_bonus_nomination',
          detail: `<@${b.proposer_id}> and <@${b.beneficiary_id}> nominated each other for Group Bonuses this season.`,
        });
      }
    }

    // 3. Telemetry summary
    const tradeStateRows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM trades WHERE season_id = ? GROUP BY status')
      .all(seasonId) as Array<{ status: string; cnt: number }>;
    const tradeCounts: Record<string, number> = {};
    let totalTrades = 0;
    for (const r of tradeStateRows) {
      tradeCounts[r.status] = r.cnt;
      totalTrades += r.cnt;
    }

    const wagerStateRows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM wagers WHERE season_id = ? GROUP BY status')
      .all(seasonId) as Array<{ status: string; cnt: number }>;
    const wagerCounts: Record<string, number> = {};
    for (const r of wagerStateRows) {
      wagerCounts[r.status] = r.cnt;
    }

    const perkBurnsTotal = (
      this.db
        .prepare('SELECT COALESCE(SUM(cost), 0) AS total FROM perks_used WHERE season_id = ?')
        .get(seasonId) as { total: number }
    ).total;

    const bonusMintsTotal = (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(delta), 0) AS total FROM ledger_events WHERE season_id = ? AND event_type = 'bonus_mint'`,
        )
        .get(seasonId) as { total: number }
    ).total;

    const ttaRow = this.db
      .prepare(
        `SELECT AVG(accepted_at - created_at) AS avg_tta FROM trades WHERE season_id = ? AND accepted_at IS NOT NULL`,
      )
      .get(seasonId) as { avg_tta: number | null };

    const disputeVotes = (
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM votes WHERE season_id = ? AND vote_type = 'trade_dispute'`)
        .get(seasonId) as { cnt: number }
    ).cnt;

    const dailySnapshotDays = (
      this.db
        .prepare('SELECT COUNT(DISTINCT snapshot_date) AS cnt FROM daily_balance_snapshots WHERE season_id = ?')
        .get(seasonId) as { cnt: number }
    ).cnt;

    return {
      seasonId,
      consistency,
      reciprocalPairs,
      unusualTitleActivity,
      telemetry: {
        seasonId,
        tradeCounts,
        wagerCounts,
        perkBurnsTotal,
        bonusMintsTotal,
        avgTimeToAcceptMs: ttaRow.avg_tta !== null ? Math.round(ttaRow.avg_tta) : null,
        disputeRate: totalTrades > 0 ? disputeVotes / totalTrades : 0,
        dailySnapshotDays,
      },
    };
  }
}
