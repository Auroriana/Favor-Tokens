import { DB, getCurrentSeasonId } from '../db/database.js';
import { getManilaWeekKey } from '../time.js';

export interface UserSeasonStats {
  userId: string;
  favorsCompletedRaw: number;
  favorsCompletedCapped: number;
  uniqueRequestors: number;
  tokensBurned: number;
  wagersWon: number;
}

export interface LeaderboardReport {
  seasonId: number;
  stats: UserSeasonStats[];
  mostFavorsWinners: UserSeasonStats[];
  mostBurnedWinners: UserSeasonStats[];
}

export function unorderedPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export class LeaderboardService {
  private readonly db: DB;

  constructor(db: DB) {
    this.db = db;
  }

  computeLeaderboard(seasonId: number = getCurrentSeasonId(this.db)): LeaderboardReport {
    const activeUsers = this.db
      .prepare('SELECT user_id FROM users WHERE archived = 0')
      .all() as Array<{ user_id: string }>;

    const map = new Map<
      string,
      {
        raw: number;
        capped: number;
        uniqueReqs: Set<string>;
        burned: number;
        wagersWon: number;
      }
    >();

    const ensure = (uid: string) => {
      let entry = map.get(uid);
      if (!entry) {
        entry = { raw: 0, capped: 0, uniqueReqs: new Set(), burned: 0, wagersWon: 0 };
        map.set(uid, entry);
      }
      return entry;
    };

    for (const u of activeUsers) {
      ensure(u.user_id);
    }

    // Completed favors AND bounties in this season, ordered chronologically
    const completedTrades = this.db
      .prepare(
        `SELECT id, requestor_id, acceptor_id, resolved_at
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
      resolved_at: number;
    }>;

    // Pair-cap: only the FIRST completed favor per UNORDERED user pair per Manila-week counts.
    const seenPairWeek = new Set<string>();
    for (const t of completedTrades) {
      const acc = ensure(t.acceptor_id);
      acc.raw += 1;

      const weekKey = getManilaWeekKey(t.resolved_at);
      const key = `${weekKey}|${unorderedPairKey(t.requestor_id, t.acceptor_id)}`;
      if (!seenPairWeek.has(key)) {
        seenPairWeek.add(key);
        acc.capped += 1;
        acc.uniqueReqs.add(t.requestor_id);
      }
    }

    // Perks burned only (unspent balance NEVER counts)
    const perkRows = this.db
      .prepare(
        `SELECT user_id, COALESCE(SUM(cost), 0) AS total
         FROM perks_used
         WHERE season_id = ?
         GROUP BY user_id`,
      )
      .all(seasonId) as Array<{ user_id: string; total: number }>;

    for (const p of perkRows) {
      ensure(p.user_id).burned = p.total;
    }

    // Wagers won (raw stat)
    const wagerRows = this.db
      .prepare(
        `SELECT winner_id, COUNT(*) AS cnt
         FROM wagers
         WHERE season_id = ?
           AND status IN ('completed', 'auto_completed', 'resolved_completed')
           AND winner_id IS NOT NULL
         GROUP BY winner_id`,
      )
      .all(seasonId) as Array<{ winner_id: string; cnt: number }>;

    for (const w of wagerRows) {
      ensure(w.winner_id).wagersWon = w.cnt;
    }

    // Only rank non-archived users for season titles
    const activeSet = new Set(activeUsers.map((u) => u.user_id));
    const stats: UserSeasonStats[] = [];
    for (const [userId, data] of map.entries()) {
      if (!activeSet.has(userId)) continue;
      stats.push({
        userId,
        favorsCompletedRaw: data.raw,
        favorsCompletedCapped: data.capped,
        uniqueRequestors: data.uniqueReqs.size,
        tokensBurned: data.burned,
        wagersWon: data.wagersWon,
      });
    }

    const byFavors = [...stats].sort(
      (a, b) =>
        b.favorsCompletedCapped - a.favorsCompletedCapped ||
        b.uniqueRequestors - a.uniqueRequestors ||
        b.favorsCompletedRaw - a.favorsCompletedRaw,
    );

    const mostFavorsWinners: UserSeasonStats[] = [];
    if (byFavors[0] && byFavors[0].favorsCompletedCapped > 0) {
      const top = byFavors[0];
      for (const s of byFavors) {
        if (
          s.favorsCompletedCapped === top.favorsCompletedCapped &&
          s.uniqueRequestors === top.uniqueRequestors
        ) {
          mostFavorsWinners.push(s);
        } else {
          break;
        }
      }
    }

    const byBurned = [...stats].sort((a, b) => b.tokensBurned - a.tokensBurned);
    const mostBurnedWinners: UserSeasonStats[] = [];
    if (byBurned[0] && byBurned[0].tokensBurned > 0) {
      const top = byBurned[0];
      for (const s of byBurned) {
        if (s.tokensBurned === top.tokensBurned) {
          mostBurnedWinners.push(s);
        } else {
          break;
        }
      }
    }

    return {
      seasonId,
      stats: byFavors,
      mostFavorsWinners,
      mostBurnedWinners,
    };
  }
}
