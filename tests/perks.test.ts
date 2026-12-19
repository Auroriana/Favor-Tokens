import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/db/database.js';
import { ECONOMY, loadPerks } from '../src/config.js';
import { EconomyService } from '../src/services/economy.js';
import { PerkService } from '../src/services/perks.js';
import { WagerService } from '../src/services/wagers.js';
import { VoteService } from '../src/services/votes.js';
import { TickService } from '../src/services/tick.js';
import { FakeClock } from '../src/time.js';

const DAY = 24 * 60 * 60 * 1000;

describe('PerkService: cooldowns, nickname opt-out, hierarchy, and 7-day reversion', () => {
  let db: DB;
  let clock: FakeClock;
  let economy: EconomyService;
  let perksService: PerkService;
  let tick: TickService;

  beforeEach(() => {
    // Wednesday 2026-06-03 12:00 Manila = 2026-06-03 04:00 UTC
    clock = new FakeClock(Date.UTC(2026, 5, 3, 4, 0, 0));
    db = openDatabase(':memory:', clock);
    economy = new EconomyService(db, clock, ECONOMY);
    const perks = loadPerks();
    perksService = new PerkService(db, economy, perks, clock, ECONOMY);
    const wagers = new WagerService(db, economy, clock, ECONOMY);
    const votes = new VoteService(db, economy, wagers, clock, ECONOMY);
    tick = new TickService(db, economy, wagers, votes, clock, ECONOMY);
  });

  it('burns tokens and enforces Manila weekly cooldown', () => {
    economy.ensureUser('alice'); // 5 tokens

    const r1 = perksService.redeemPerk({ userId: 'alice', perkName: 'veto-map-mode' });
    expect(r1.ok).toBe(true);
    expect(economy.getUser('alice')!.balance).toBe(3);

    // Second veto in the same Manila week is blocked
    const r2 = perksService.redeemPerk({ userId: 'alice', perkName: 'veto-map-mode' });
    expect(r2.ok).toBe(false);
    if (!r2.ok && !r2.alreadyHandled) expect(r2.code).toBe('COOLDOWN');

    // Advance to next Manila week (Monday 2026-06-08 00:01 Manila = 2026-06-07 16:01 UTC)
    clock.set(Date.UTC(2026, 5, 7, 16, 1, 0));
    const r3 = perksService.redeemPerk({ userId: 'alice', perkName: 'veto-map-mode' });
    expect(r3.ok).toBe(true);
    expect(economy.getUser('alice')!.balance).toBe(1);

    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('blocks nickname perk when target opted out, is owner, or is unmanageable', () => {
    economy.ensureUser('alice');
    economy.ensureUser('bob');

    // Owner blocked
    const ownerRes = perksService.redeemPerk({
      userId: 'alice',
      perkName: 'set-nickname-1-week',
      targetUserId: 'bob',
      newNickname: 'Sir Bob',
      targetIsOwner: true,
      targetManageable: false,
    });
    expect(ownerRes.ok).toBe(false);

    // Unmanageable role blocked
    const roleRes = perksService.redeemPerk({
      userId: 'alice',
      perkName: 'set-nickname-1-week',
      targetUserId: 'bob',
      newNickname: 'Sir Bob',
      targetIsOwner: false,
      targetManageable: false,
    });
    expect(roleRes.ok).toBe(false);

    // Opted out blocked
    economy.setNicknameOptOut('bob', true);
    const optOutRes = perksService.redeemPerk({
      userId: 'alice',
      perkName: 'set-nickname-1-week',
      targetUserId: 'bob',
      newNickname: 'Sir Bob',
      targetIsOwner: false,
      targetManageable: true,
    });
    expect(optOutRes.ok).toBe(false);
    if (!optOutRes.ok && !optOutRes.alreadyHandled) expect(optOutRes.code).toBe('TARGET_OPTED_OUT');
    expect(economy.getUser('alice')!.balance).toBe(5); // nothing burned
  });

  it('schedules 7-day nickname reversion and preserves original nickname across stacked perks', () => {
    economy.ensureUser('alice');
    economy.ensureUser('carol');
    economy.ensureUser('bob');

    const r1 = perksService.redeemPerk({
      userId: 'alice',
      perkName: 'set-nickname-1-week',
      targetUserId: 'bob',
      previousNickname: 'OriginalBob',
      newNickname: 'FunnyBob1',
      targetIsOwner: false,
      targetManageable: true,
    });
    expect(r1.ok).toBe(true);

    // 2 days later, carol also renames bob -> original nickname 'OriginalBob' is preserved and older revert is superseded
    clock.advance(2 * DAY);
    const r2 = perksService.redeemPerk({
      userId: 'carol',
      perkName: 'set-nickname-1-week',
      targetUserId: 'bob',
      previousNickname: 'FunnyBob1',
      newNickname: 'FunnyBob2',
      targetIsOwner: false,
      targetManageable: true,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.data.previous_nickname).toBe('OriginalBob');

    // At day 7 from r1 (day 5 from r2): should NOT revert yet
    clock.advance(5 * DAY);
    expect(tick.runTick().dueNicknameReverts).toHaveLength(0);

    // At day 7 from r2: dueNicknameReverts returns r2 with OriginalBob
    clock.advance(2 * DAY);
    const res = tick.runTick();
    expect(res.dueNicknameReverts).toHaveLength(1);
    expect(res.dueNicknameReverts[0]!.previous_nickname).toBe('OriginalBob');

    tick.markNicknameReverted(res.dueNicknameReverts[0]!.id);
    expect(tick.runTick().dueNicknameReverts).toHaveLength(0);
    expect(economy.verifyConsistency().ok).toBe(true);
  });
});
