import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/db/database.js';
import { ECONOMY } from '../src/config.js';
import { EconomyService, getAvailableBalance } from '../src/services/economy.js';
import { TradeService } from '../src/services/trades.js';
import { WagerService } from '../src/services/wagers.js';
import { VoteService } from '../src/services/votes.js';
import { TickService } from '../src/services/tick.js';
import { FakeClock } from '../src/time.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('State machine, tick loop, reminders, votes, and idempotency', () => {
  let db: DB;
  let clock: FakeClock;
  let economy: EconomyService;
  let trades: TradeService;
  let wagers: WagerService;
  let votes: VoteService;
  let tick: TickService;

  beforeEach(() => {
    clock = new FakeClock(Date.UTC(2026, 5, 1, 2, 0, 0)); // 2026-06-01 10:00 Manila
    db = openDatabase(':memory:', clock);
    economy = new EconomyService(db, clock, ECONOMY);
    trades = new TradeService(db, economy, clock, ECONOMY);
    wagers = new WagerService(db, economy, clock, ECONOMY);
    votes = new VoteService(db, economy, wagers, clock, ECONOMY);
    tick = new TickService(db, economy, wagers, votes, clock, ECONOMY);
  });

  function startTrade(req = 'alice', acc = 'bob', amount = 2, isPrivate = false) {
    const created = trades.createFavor({
      requestorId: req,
      acceptorId: acc,
      amount,
      description: 'Help move couch',
      isPrivate,
    });
    if (!created.ok) throw new Error(created.message);
    const id = created.data.id;
    expect(trades.acceptFavor(id, acc).ok).toBe(true);
    expect(trades.confirmStart(id, req).ok).toBe(true);
    const second = trades.confirmStart(id, acc);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.data.bothConfirmed).toBe(true);
    return id;
  }

  it('handles full happy path + double-click idempotency', () => {
    const created = trades.createFavor({
      requestorId: 'alice',
      acceptorId: 'bob',
      amount: 3,
      description: 'Carry groceries',
      isPrivate: false,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.data.id;

    // Escrow locked immediately at creation
    expect(economy.getUser('alice')!.locked).toBe(3);
    expect(getAvailableBalance(economy.getUser('alice')!)).toBe(2);

    // Accept + duplicate accept is harmless
    expect(trades.acceptFavor(id, 'bob').ok).toBe(true);
    const dupAccept = trades.acceptFavor(id, 'bob');
    expect(dupAccept.ok).toBe(false);
    expect(dupAccept.alreadyHandled).toBe(true);

    // Confirm start: alice presses twice -> second is idempotent; then bob confirms -> started
    const c1 = trades.confirmStart(id, 'alice');
    expect(c1.ok && !c1.data.bothConfirmed).toBe(true);
    const c1Dup = trades.confirmStart(id, 'alice');
    expect(!c1Dup.ok && c1Dup.alreadyHandled).toBe(true);

    const c2 = trades.confirmStart(id, 'bob');
    expect(c2.ok && c2.data.bothConfirmed && c2.data.trade.status === 'started').toBe(true);

    // Complete + confirm + duplicate confirm (stale button)
    expect(trades.markComplete(id, 'bob').ok).toBe(true);
    expect(trades.confirmComplete(id, 'alice').ok).toBe(true);
    const dupConfirm = trades.confirmComplete(id, 'alice');
    expect(!dupConfirm.ok && dupConfirm.alreadyHandled).toBe(true);

    expect(economy.getUser('alice')!.balance).toBe(2);
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.getUser('bob')!.balance).toBe(8);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('enforces MAX_OPEN_REQUESTS = 3 and refunds on decline, cancel, and 48h expiry', () => {
    const r1 = trades.createFavor({ requestorId: 'alice', acceptorId: 'bob', amount: 1, description: 'f1', isPrivate: false });
    const r2 = trades.createBounty({ requestorId: 'alice', amount: 1, description: 'b1' });
    const r3 = trades.createFavor({ requestorId: 'alice', acceptorId: 'carol', amount: 1, description: 'f2', isPrivate: false });
    expect(r1.ok && r2.ok && r3.ok).toBe(true);

    // 4th pending request rejected
    const r4 = trades.createBounty({ requestorId: 'alice', amount: 1, description: 'b2' });
    expect(r4.ok).toBe(false);
    if (!r4.ok && !r4.alreadyHandled) expect(r4.code).toBe('MAX_OPEN_REQUESTS');

    // Decline r1 -> refunds 1, opens slot
    if (!r1.ok || !r2.ok || !r3.ok) return;
    expect(trades.declineFavor(r1.data.id, 'bob').ok).toBe(true);
    expect(economy.getUser('alice')!.locked).toBe(2);

    // Cancel r2 -> refunds 1
    expect(trades.cancelPending(r2.data.id, 'alice').ok).toBe(true);
    expect(economy.getUser('alice')!.locked).toBe(1);

    // Advance 48h -> r3 expires and refunds 1
    clock.advance(48 * HOUR - 1000);
    expect(tick.runTick().expiredPendingTrades).toHaveLength(0);
    clock.advance(1000);
    const res = tick.runTick();
    expect(res.expiredPendingTrades.map((t) => t.id)).toEqual([r3.data.id]);
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('handles bounty race condition (first claim wins) and blocks locked-out users', () => {
    const b = trades.createBounty({ requestorId: 'alice', amount: 2, description: 'Farm mats' });
    expect(b.ok).toBe(true);
    if (!b.ok) return;

    // Self-claim rejected
    expect(trades.claimBounty(b.data.id, 'alice').ok).toBe(false);

    // First claimer wins, second gets alreadyHandled
    const claim1 = trades.claimBounty(b.data.id, 'bob');
    expect(claim1.ok).toBe(true);
    const claim2 = trades.claimBounty(b.data.id, 'carol');
    expect(!claim2.ok && claim2.alreadyHandled).toBe(true);

    // Pre-start cancel by either party refunds free
    expect(trades.cancelPreStart(b.data.id, 'bob').ok).toBe(true);
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('expires Accepted trades after 72h with no start (free refund)', () => {
    const f = trades.createFavor({ requestorId: 'alice', acceptorId: 'bob', amount: 2, description: 'Task', isPrivate: false });
    if (!f.ok) throw new Error();
    trades.acceptFavor(f.data.id, 'bob');
    trades.confirmStart(f.data.id, 'alice'); // Only one side confirmed!

    clock.advance(72 * HOUR - 1000);
    expect(tick.runTick().expiredNoStartTrades).toHaveLength(0);

    clock.advance(1000);
    const res = tick.runTick();
    expect(res.expiredNoStartTrades).toHaveLength(1);
    expect(res.expiredNoStartTrades[0]!.status).toBe('expired_nostart');
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('auto-completes after 48h silence and sends reminder once 24h before', () => {
    const id = startTrade('alice', 'bob', 2);
    expect(trades.markComplete(id, 'bob').ok).toBe(true);

    // At +23h59m: no reminder yet
    clock.advance(24 * HOUR - 60_000);
    expect(tick.runTick().dueReminders).toHaveLength(0);

    // At +24h: reminder fires ONCE
    clock.advance(60_000);
    const t1 = tick.runTick();
    expect(t1.dueReminders).toHaveLength(1);
    expect(t1.dueReminders[0]!.user_id).toBe('alice');
    expect(t1.dueReminders[0]!.kind).toBe('completion_confirm');

    // Subsequent tick does NOT re-send reminder
    clock.advance(60_000);
    expect(tick.runTick().dueReminders).toHaveLength(0);

    // At +48h: auto-completed, bob paid
    clock.advance(24 * HOUR - 60_000);
    const t2 = tick.runTick();
    expect(t2.autoCompletedTrades).toHaveLength(1);
    expect(t2.autoCompletedTrades[0]!.status).toBe('auto_completed');
    expect(economy.getUser('alice')!.balance).toBe(3);
    expect(economy.getUser('bob')!.balance).toBe(7);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('processes flake claim with 6h-before reminder, uncontested 24h flake, and fine vs lockout', () => {
    const id = startTrade('alice', 'bob', 2);
    expect(trades.claimFlake(id, 'alice').ok).toBe(true);

    // 24h window -> reminder 6h before = at +18h
    clock.advance(18 * HOUR - 1000);
    expect(tick.runTick().dueReminders).toHaveLength(0);
    clock.advance(1000);
    const rTick = tick.runTick();
    expect(rTick.dueReminders).toHaveLength(1);
    expect(rTick.dueReminders[0]!.user_id).toBe('bob');
    expect(rTick.dueReminders[0]!.kind).toBe('flake_response');

    // No duplicate reminder
    clock.advance(HOUR);
    expect(tick.runTick().dueReminders).toHaveLength(0);

    // At +24h: uncontested -> flaked, alice refunded 2 + bob pays 1 fine to alice
    clock.advance(5 * HOUR);
    const fTick = tick.runTick();
    expect(fTick.uncontestedFlakedTrades).toHaveLength(1);
    expect(fTick.uncontestedFlakedTrades[0]!.penalty.outcome).toBe('fine');
    expect(economy.getUser('alice')!.balance).toBe(6); // 5 + 1 fine
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.getUser('bob')!.balance).toBe(4); // 5 - 1 fine
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('pays acceptor in full when requestor cancels after start, and voids Started trades after 7 days', () => {
    const id1 = startTrade('alice', 'bob', 2);
    const cancelRes = trades.cancelAfterStart(id1, 'alice');
    expect(cancelRes.ok).toBe(true);
    expect(economy.getUser('alice')!.balance).toBe(3);
    expect(economy.getUser('bob')!.balance).toBe(7);

    const id2 = startTrade('alice', 'bob', 2);
    clock.advance(7 * DAY - 1000);
    expect(tick.runTick().voidedStartedTrades).toHaveLength(0);

    clock.advance(1000);
    const res = tick.runTick();
    expect(res.voidedStartedTrades.map((t) => t.id)).toEqual([id2]);
    expect(economy.getUser('alice')!.balance).toBe(3);
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.getUser('bob')!.balance).toBe(7);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('resolves trade dispute votes (completed, flaked, tie->void, no-quorum->void) and allows changing vote', () => {
    // 1. Resolved-Completed
    const id1 = startTrade('alice', 'bob', 2);
    trades.markComplete(id1, 'bob');
    // Insufficient voters blocked
    const failDisp = trades.disputeCompletion(id1, 'alice', 1);
    expect(failDisp.ok).toBe(false);

    const disp1 = trades.disputeCompletion(id1, 'alice', 3);
    expect(disp1.ok).toBe(true);
    if (!disp1.ok) return;
    const vote1 = disp1.data.voteId;

    // Involved parties cannot vote
    expect(votes.castBallot(vote1, 'alice', 'flaked').ok).toBe(false);
    expect(votes.castBallot(vote1, 'bob', 'completed').ok).toBe(false);

    // Voter changes ballot before close
    expect(votes.castBallot(vote1, 'v1', 'flaked').ok).toBe(true);
    const changed = votes.castBallot(vote1, 'v1', 'completed');
    expect(changed.ok && changed.data.changed).toBe(true);
    expect(votes.castBallot(vote1, 'v2', 'completed').ok).toBe(true);

    clock.advance(48 * HOUR);
    const t1 = tick.runTick();
    expect(t1.resolvedVotes).toHaveLength(1);
    expect(t1.resolvedVotes[0]!.trade?.status).toBe('resolved_completed');
    expect(economy.getUser('alice')!.balance).toBe(3);
    expect(economy.getUser('bob')!.balance).toBe(7);

    // 2. Tie -> Void (refund, no penalty)
    const id2 = startTrade('alice', 'bob', 2);
    trades.claimFlake(id2, 'alice');
    const disp2 = trades.contestFlake(id2, 'bob', 3);
    if (!disp2.ok) throw new Error();
    votes.castBallot(disp2.data.voteId, 'v1', 'flaked');
    votes.castBallot(disp2.data.voteId, 'v2', 'completed');

    clock.advance(48 * HOUR);
    const t2 = tick.runTick();
    expect(t2.resolvedVotes[0]!.trade?.status).toBe('void');
    expect(t2.resolvedVotes[0]!.vote.outcome).toBe('tie');
    expect(economy.getUser('alice')!.balance).toBe(3);
    expect(economy.getUser('alice')!.locked).toBe(0);

    // 3. Resolved-Flaked
    const id3 = startTrade('alice', 'bob', 2);
    trades.claimFlake(id3, 'alice');
    const disp3 = trades.contestFlake(id3, 'bob', 3);
    if (!disp3.ok) throw new Error();
    votes.castBallot(disp3.data.voteId, 'v1', 'flaked');
    votes.castBallot(disp3.data.voteId, 'v2', 'flaked');

    clock.advance(48 * HOUR);
    const t3 = tick.runTick();
    expect(t3.resolvedVotes[0]!.trade?.status).toBe('resolved_flaked');
    expect(t3.resolvedVotes[0]!.flakePenalty?.outcome).toBe('fine');
    expect(economy.getUser('alice')!.balance).toBe(4);
    expect(economy.getUser('bob')!.balance).toBe(6);

    // 4. No quorum -> Void
    const id4 = startTrade('alice', 'bob', 2);
    trades.markComplete(id4, 'bob');
    const disp4 = trades.disputeCompletion(id4, 'alice', 3);
    if (!disp4.ok) throw new Error();
    votes.castBallot(disp4.data.voteId, 'v1', 'completed'); // only 1 vote < quorum 2

    clock.advance(48 * HOUR);
    const t4 = tick.runTick();
    expect(t4.resolvedVotes[0]!.trade?.status).toBe('void');
    expect(t4.resolvedVotes[0]!.vote.outcome).toBe('no_quorum');
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('handles full wager lifecycle: 48h expire, auto-confirm with 24h reminder, and dispute vote', () => {
    // 1. Expire posted wager after 48h
    const w1 = wagers.createWager({ creatorId: 'alice', opponentId: 'bob', amount: 2, description: '1v1 chess' });
    if (!w1.ok) throw new Error();
    expect(economy.getUser('alice')!.locked).toBe(2);
    clock.advance(48 * HOUR);
    expect(tick.runTick().expiredPostedWagers.map((w) => w.id)).toEqual([w1.data.id]);
    expect(economy.getUser('alice')!.locked).toBe(0);

    // 2. Accept -> Report winner -> 24h reminder -> 48h auto-confirm
    const w2 = wagers.createWager({ creatorId: 'alice', opponentId: 'bob', amount: 3, description: 'Dota match' });
    if (!w2.ok) throw new Error();
    expect(wagers.acceptWager(w2.data.id, 'bob').ok).toBe(true);
    expect(economy.getUser('alice')!.locked).toBe(3);
    expect(economy.getUser('bob')!.locked).toBe(3);

    expect(wagers.reportWinner(w2.data.id, 'alice', 'alice').ok).toBe(true);
    // Reporter cannot confirm own report
    expect(wagers.confirmWinner(w2.data.id, 'alice').ok).toBe(false);

    clock.advance(24 * HOUR);
    const remTick = tick.runTick();
    expect(remTick.dueReminders).toHaveLength(1);
    expect(remTick.dueReminders[0]!.user_id).toBe('bob');

    clock.advance(24 * HOUR);
    const autoTick = tick.runTick();
    expect(autoTick.autoConfirmedWagers).toHaveLength(1);
    expect(economy.getUser('alice')!.balance).toBe(8);
    expect(economy.getUser('bob')!.balance).toBe(2);
    expect(economy.getUser('alice')!.locked).toBe(0);
    expect(economy.getUser('bob')!.locked).toBe(0);

    // 3. Wager dispute vote -> opponent_wins
    const w3 = wagers.createWager({ creatorId: 'alice', opponentId: 'bob', amount: 2, description: 'Mario Kart' });
    if (!w3.ok) throw new Error();
    expect(wagers.acceptWager(w3.data.id, 'bob').ok).toBe(true);
    expect(wagers.reportWinner(w3.data.id, 'alice', 'alice').ok).toBe(true);
    const contest = wagers.contestWinner(w3.data.id, 'bob', 3);
    if (!contest.ok) throw new Error();
    votes.castBallot(contest.data.voteId, 'v1', 'opponent_wins');
    votes.castBallot(contest.data.voteId, 'v2', 'opponent_wins');

    clock.advance(48 * HOUR);
    const dispTick = tick.runTick();
    expect(dispTick.resolvedVotes[0]!.wager?.winner_id).toBe('bob');
    expect(economy.getUser('alice')!.balance).toBe(6);
    expect(economy.getUser('bob')!.balance).toBe(4);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('checks Group Bonus eligibility both at proposal AND at resolution', () => {
    economy.ensureUser('alice');
    economy.ensureUser('bob');
    economy.ensureUser('carol');

    const v = votes.createBonusVote({
      proposerId: 'alice',
      beneficiaryId: 'bob',
      reason: 'Organized game night',
      eligibleVoterCount: 3,
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;

    // Voters vote yes
    votes.castBallot(v.data.id, 'v1', 'yes');
    votes.castBallot(v.data.id, 'v2', 'yes');

    // Before vote resolves, bob reaches SOFT_CAP (12) via trades!
    const f = trades.createFavor({ requestorId: 'alice', acceptorId: 'bob', amount: 7, description: 'Big favor', isPrivate: false });
    if (!f.ok) throw new Error();
    trades.acceptFavor(f.data.id, 'bob');
    trades.confirmStart(f.data.id, 'alice');
    trades.confirmStart(f.data.id, 'bob');
    trades.markComplete(f.data.id, 'bob');
    trades.confirmComplete(f.data.id, 'alice');
    expect(economy.getUser('bob')!.balance).toBe(12);

    // Vote expires -> passes ballot check, but resolution re-checks SOFT_CAP and skips!
    clock.advance(48 * HOUR);
    const res = tick.runTick();
    expect(res.resolvedVotes).toHaveLength(1);
    expect(res.resolvedVotes[0]!.vote.status).toBe('skipped_cap');
    expect(res.resolvedVotes[0]!.vote.outcome).toBe('soft_cap');
    expect(economy.getUser('bob')!.balance).toBe(12); // NOT minted!
    expect(economy.verifyConsistency().ok).toBe(true);
  });
});
