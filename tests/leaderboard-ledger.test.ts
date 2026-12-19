import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/db/database.js';
import { ECONOMY, loadPerks } from '../src/config.js';
import { EconomyService } from '../src/services/economy.js';
import { TradeService } from '../src/services/trades.js';
import { PerkService } from '../src/services/perks.js';
import { LeaderboardService } from '../src/services/leaderboard.js';
import { formatTradeLedgerMessage } from '../src/services/ledger-format.js';
import { FakeClock } from '../src/time.js';

const DAY = 24 * 60 * 60 * 1000;

describe('Ledger privacy formatting and pair-capped leaderboard', () => {
  let db: DB;
  let clock: FakeClock;
  let economy: EconomyService;
  let trades: TradeService;
  let perks: PerkService;
  let leaderboard: LeaderboardService;

  beforeEach(() => {
    // Monday 2026-06-08 10:00 Manila = 2026-06-08 02:00 UTC
    clock = new FakeClock(Date.UTC(2026, 5, 8, 2, 0, 0));
    db = openDatabase(':memory:', clock);
    economy = new EconomyService(db, clock, ECONOMY);
    trades = new TradeService(db, economy, clock, ECONOMY);
    perks = new PerkService(db, economy, loadPerks(), clock, ECONOMY);
    leaderboard = new LeaderboardService(db);
  });

  function completeFavor(req: string, acc: string, amount = 1, isPrivate = false, desc = 'Task') {
    const f = trades.createFavor({ requestorId: req, acceptorId: acc, amount, description: desc, isPrivate });
    if (!f.ok) throw new Error(f.message);
    trades.acceptFavor(f.data.id, acc);
    trades.confirmStart(f.data.id, req);
    trades.confirmStart(f.data.id, acc);
    trades.markComplete(f.data.id, acc);
    const done = trades.confirmComplete(f.data.id, req);
    if (!done.ok) throw new Error(done.message);
    return done.data;
  }

  function completeBounty(poster: string, claimer: string, amount = 1, desc = 'Bounty task') {
    const b = trades.createBounty({ requestorId: poster, amount, description: desc });
    if (!b.ok) throw new Error(b.message);
    trades.claimBounty(b.data.id, claimer);
    trades.confirmStart(b.data.id, poster);
    trades.confirmStart(b.data.id, claimer);
    trades.markComplete(b.data.id, claimer);
    const done = trades.confirmComplete(b.data.id, poster);
    if (!done.ok) throw new Error(done.message);
    return done.data;
  }

  it('never leaks private trade names or description to the ledger', () => {
    const secret = 'TOP_SECRET_CONFIDENTIAL_TASK_999';
    const priv = completeFavor('alice', 'bob', 3, true, secret);
    const line = formatTradeLedgerMessage(priv);
    expect(line).toBe('Private Favor Completed - 3 tokens');
    expect(line).not.toContain('alice');
    expect(line).not.toContain('bob');
    expect(line).not.toContain(secret);

    const pub = completeFavor('alice', 'bob', 2, false, 'Public task');
    const pubLine = formatTradeLedgerMessage(pub);
    expect(pubLine).toContain('<@alice>');
    expect(pubLine).toContain('<@bob>');
    expect(pubLine).toContain('Public task');
  });

  it('enforces unordered pair-per-Manila-week cap, counts bounties, applies unique-requestor tie-breaker, and counts perks-only for burns', () => {
    // Week 1:
    // Alice -> Bob (counts for Bob, pair {alice, bob} week 1)
    completeFavor('alice', 'bob', 1);
    // Ping-pong Bob -> Alice in SAME week (pair {alice, bob} already used in week 1 -> does NOT count for Alice!)
    completeFavor('bob', 'alice', 1);
    // Another Alice -> Bob in SAME week (does NOT count)
    completeFavor('alice', 'bob', 1);

    // Carol posts a bounty claimed by Dave -> counts for Dave (pair {carol, dave} week 1)
    completeBounty('carol', 'dave', 1);
    // Eve -> Dave -> counts for Dave (pair {dave, eve} week 1 -> Dave now has 2 capped, 2 unique requestors)
    completeFavor('eve', 'dave', 1);

    // Advance to Week 2 (next Monday Manila)
    clock.advance(7 * DAY);
    // Alice -> Bob in Week 2 -> counts for Bob (Bob now has 2 capped, 1 unique requestor: alice)
    completeFavor('alice', 'bob', 1);

    // Both Bob and Dave have 2 pair-capped favors, but Dave has 2 unique requestors vs Bob's 1 -> Dave wins tie-breaker!
    // Meanwhile Alice has raw=1, capped=0 (her ping-pong with Bob was capped).
    // Give Frank a huge unspent balance via transfer — must NOT count for Most Tokens Burned
    economy.ensureUser('frank');
    completeFavor('eve', 'frank', 4);
    expect(economy.getUser('frank')!.balance).toBe(9);

    // Carol burns 3 tokens on pick-game-night-title perk
    perks.redeemPerk({ userId: 'carol', perkName: 'pick-game-night-title' });

    const lb = leaderboard.computeLeaderboard();
    expect(lb.mostFavorsWinners.map((w) => w.userId)).toEqual(['dave']);
    expect(lb.mostFavorsWinners[0]!.favorsCompletedCapped).toBe(2);
    expect(lb.mostFavorsWinners[0]!.uniqueRequestors).toBe(2);

    const bobStats = lb.stats.find((s) => s.userId === 'bob')!;
    expect(bobStats.favorsCompletedRaw).toBe(3);
    expect(bobStats.favorsCompletedCapped).toBe(2);
    expect(bobStats.uniqueRequestors).toBe(1);

    const aliceStats = lb.stats.find((s) => s.userId === 'alice')!;
    expect(aliceStats.favorsCompletedRaw).toBe(1);
    expect(aliceStats.favorsCompletedCapped).toBe(0);

    expect(lb.mostBurnedWinners.map((w) => w.userId)).toEqual(['carol']);
    expect(lb.mostBurnedWinners[0]!.tokensBurned).toBe(3);
  });
});
