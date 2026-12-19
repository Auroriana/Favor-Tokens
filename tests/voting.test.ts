import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/db/database.js';
import { ECONOMY } from '../src/config.js';
import { EconomyService } from '../src/services/economy.js';
import { WagerService } from '../src/services/wagers.js';
import { VoteService } from '../src/services/votes.js';
import { TickService } from '../src/services/tick.js';
import { FakeClock } from '../src/time.js';

const HOUR = 60 * 60 * 1000;

describe('Voting rules: quorum, ties, vote changes, and bonus caps', () => {
  let db: DB;
  let clock: FakeClock;
  let economy: EconomyService;
  let votes: VoteService;
  let tick: TickService;

  beforeEach(() => {
    clock = new FakeClock(Date.UTC(2026, 6, 1, 2, 0, 0));
    db = openDatabase(':memory:', clock);
    economy = new EconomyService(db, clock, ECONOMY);
    const wagers = new WagerService(db, economy, clock, ECONOMY);
    votes = new VoteService(db, economy, wagers, clock, ECONOMY);
    tick = new TickService(db, economy, wagers, votes, clock, ECONOMY);
  });

  it('rejects bonus proposal when eligible voters < QUORUM, passes on strict majority yes, fails on tie', () => {
    const lowQuorum = votes.createBonusVote({
      proposerId: 'p1',
      beneficiaryId: 'b1',
      reason: 'Helped out',
      eligibleVoterCount: 1,
    });
    expect(lowQuorum.ok).toBe(false);

    // Passing vote
    const v1 = votes.createBonusVote({
      proposerId: 'p1',
      beneficiaryId: 'b1',
      reason: 'Hosted movie night',
      eligibleVoterCount: 3,
    });
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;

    // Proposer and beneficiary cannot vote
    expect(votes.castBallot(v1.data.id, 'p1', 'yes').ok).toBe(false);
    expect(votes.castBallot(v1.data.id, 'b1', 'yes').ok).toBe(false);

    votes.castBallot(v1.data.id, 'v1', 'yes');
    votes.castBallot(v1.data.id, 'v2', 'yes');
    votes.castBallot(v1.data.id, 'v3', 'no');

    clock.advance(48 * HOUR);
    const res1 = tick.runTick();
    expect(res1.resolvedVotes[0]!.vote.status).toBe('passed');
    expect(economy.getUser('b1')!.balance).toBe(6);

    // Tie vote -> failed
    const v2 = votes.createBonusVote({
      proposerId: 'p1',
      beneficiaryId: 'b1',
      reason: 'Second bonus attempt',
      eligibleVoterCount: 2,
    });
    if (!v2.ok) throw new Error();
    votes.castBallot(v2.data.id, 'v1', 'yes');
    votes.castBallot(v2.data.id, 'v2', 'no');

    clock.advance(48 * HOUR);
    const res2 = tick.runTick();
    expect(res2.resolvedVotes[0]!.vote.status).toBe('failed');
    expect(res2.resolvedVotes[0]!.vote.outcome).toBe('tie');
    expect(economy.getUser('b1')!.balance).toBe(6);

    // Late ballot after close is idempotently rejected
    const late = votes.castBallot(v2.data.id, 'v3', 'yes');
    expect(!late.ok && late.alreadyHandled).toBe(true);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('skips bonus at resolution if beneficiary hit monthly cap while vote was open', () => {
    const v1 = votes.createBonusVote({ proposerId: 'p1', beneficiaryId: 'b1', reason: 'r1', eligibleVoterCount: 2 });
    const v2 = votes.createBonusVote({ proposerId: 'p1', beneficiaryId: 'b1', reason: 'r2', eligibleVoterCount: 2 });
    const v3 = votes.createBonusVote({ proposerId: 'p1', beneficiaryId: 'b1', reason: 'r3', eligibleVoterCount: 2 });
    if (!v1.ok || !v2.ok || !v3.ok) throw new Error();

    for (const v of [v1.data.id, v2.data.id, v3.data.id]) {
      votes.castBallot(v, 'v1', 'yes');
      votes.castBallot(v, 'v2', 'yes');
    }

    clock.advance(48 * HOUR);
    const res = tick.runTick();
    const statuses = res.resolvedVotes.map((r) => r.vote.status);
    expect(statuses).toEqual(['passed', 'passed', 'skipped_cap']);
    expect(economy.getUser('b1')!.balance).toBe(7); // 5 + 2 max monthly bonuses
    expect(economy.verifyConsistency().ok).toBe(true);
  });
});
