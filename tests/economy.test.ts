import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/db/database.js';
import { ECONOMY, EconomyConfig } from '../src/config.js';
import {
  EconomyService,
  EconomyError,
  getAvailableBalance,
  isLockedOut,
} from '../src/services/economy.js';
import {
  FakeClock,
  getManilaDateKey,
  getManilaMonthKey,
  getManilaWeekKey,
  getManilaPeriodBounds,
  manilaMidnightToUtcMs,
} from '../src/time.js';

describe('Time utilities (Asia/Manila)', () => {
  it('computes Manila date, month, and ISO week keys across UTC midnight boundaries', () => {
    // 2026-03-31 16:30 UTC is 2026-04-01 00:30 Asia/Manila
    const ms = Date.UTC(2026, 2, 31, 16, 30, 0);
    expect(getManilaDateKey(ms)).toBe('2026-04-01');
    expect(getManilaMonthKey(ms)).toBe('2026-04');
  });

  it('computes Manila week boundary starting Monday 00:00 +08:00', () => {
    // Sunday 2026-04-05 23:59 Manila = 2026-04-05 15:59 UTC
    const sundayLate = Date.UTC(2026, 3, 5, 15, 59, 0);
    // Monday 2026-04-06 00:01 Manila = 2026-04-05 16:01 UTC
    const mondayEarly = Date.UTC(2026, 3, 5, 16, 1, 0);

    expect(getManilaWeekKey(sundayLate)).not.toBe(getManilaWeekKey(mondayEarly));
    const bounds = getManilaPeriodBounds('week', mondayEarly);
    expect(bounds.startMs).toBe(manilaMidnightToUtcMs(2026, 4, 6));
    expect(bounds.endMs).toBe(manilaMidnightToUtcMs(2026, 4, 13));
  });
});

describe('EconomyService and ledger_events', () => {
  let db: DB;
  let clock: FakeClock;
  let economy: EconomyService;

  beforeEach(() => {
    // 2026-05-10 10:00 Manila = 2026-05-10 02:00 UTC
    clock = new FakeClock(Date.UTC(2026, 4, 10, 2, 0, 0));
    db = openDatabase(':memory:', clock);
    economy = new EconomyService(db, clock, ECONOMY);
  });

  it('mints JOIN_GRANT on first appearance and records append-only ledger_events', () => {
    const user = economy.ensureUser('u1');
    expect(user.balance).toBe(ECONOMY.JOIN_GRANT);
    expect(user.locked).toBe(0);
    expect(getAvailableBalance(user)).toBe(ECONOMY.JOIN_GRANT);

    // Calling ensureUser again does not double-mint
    const again = economy.ensureUser('u1');
    expect(again.balance).toBe(ECONOMY.JOIN_GRANT);

    // ledger_events is append-only (UPDATE and DELETE must fail)
    expect(() => db.prepare('UPDATE ledger_events SET delta = 99 WHERE id = 1').run()).toThrow(
      /append-only/,
    );
    expect(() => db.prepare('DELETE FROM ledger_events WHERE id = 1').run()).toThrow(/append-only/);

    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('enforces DEBT_FLOOR (-2) on escrow locks and computes available = balance - locked', () => {
    economy.ensureUser('u1'); // balance 5, available 5 -> max lock is 7 (5 - 7 = -2)

    db.transaction(() => {
      economy.lockEscrowInTx('u1', 7);
    })();

    const u = economy.getUser('u1')!;
    expect(u.balance).toBe(5);
    expect(u.locked).toBe(7);
    expect(getAvailableBalance(u)).toBe(-2);

    // Trying to lock even 1 more must fail (would be -3 < -2)
    expect(() =>
      db.transaction(() => {
        economy.lockEscrowInTx('u1', 1);
      })(),
    ).toThrow(EconomyError);

    // Unlocking 2 restores available to 0
    db.transaction(() => {
      economy.unlockEscrowInTx('u1', 2);
    })();
    expect(getAvailableBalance(economy.getUser('u1')!)).toBe(0);
  });

  it('executes untaxed 1-for-1 escrow transfers and allows balance above SOFT_CAP via player trades', () => {
    economy.ensureUser('alice'); // 5
    economy.ensureUser('bob'); // 5
    economy.ensureUser('carol'); // 5

    // Alice and Carol each send 5 to Bob -> Bob reaches 15 (above SOFT_CAP=12)
    db.transaction(() => {
      economy.lockEscrowInTx('alice', 5);
      economy.settleEscrowTransferInTx(
        'alice',
        'bob',
        5,
        'trade_transfer_out',
        'trade_transfer_in',
        'trade',
        '1',
        1,
      );
      economy.lockEscrowInTx('carol', 5);
      economy.settleEscrowTransferInTx(
        'carol',
        'bob',
        5,
        'trade_transfer_out',
        'trade_transfer_in',
        'trade',
        '2',
        1,
      );
    })();

    expect(economy.getUser('alice')!.balance).toBe(0);
    expect(economy.getUser('carol')!.balance).toBe(0);
    expect(economy.getUser('bob')!.balance).toBe(15);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('blocks Group Bonus mints at or above SOFT_CAP (12) and at monthly cap (2/month Manila)', () => {
    economy.ensureUser('bob'); // 5

    // 1st bonus in May -> 6
    const b1 = db.transaction(() => economy.mintBonusInTx('bob', 1, 1))();
    expect(b1.eligible).toBe(true);
    expect(economy.getUser('bob')!.balance).toBe(6);

    // 2nd bonus in May -> 7
    const b2 = db.transaction(() => economy.mintBonusInTx('bob', 2, 1))();
    expect(b2.eligible).toBe(true);
    expect(economy.getUser('bob')!.balance).toBe(7);

    // 3rd bonus in May -> blocked by monthly cap
    const check3 = economy.checkBonusEligibility('bob');
    expect(check3.eligible).toBe(false);
    expect(check3.reason).toBe('monthly_cap');
    const b3 = db.transaction(() => economy.mintBonusInTx('bob', 3, 1))();
    expect(b3.eligible).toBe(false);
    expect(b3.reason).toBe('monthly_cap');
    expect(economy.getUser('bob')!.balance).toBe(7);

    // Advance to June 1 00:01 Manila (May 31 16:01 UTC) -> monthly cap resets!
    clock.set(Date.UTC(2026, 4, 31, 16, 1, 0));
    expect(economy.checkBonusEligibility('bob').eligible).toBe(true);

    // Bring bob to SOFT_CAP (12) via transfer from alice
    economy.ensureUser('alice');
    db.transaction(() => {
      economy.lockEscrowInTx('alice', 5);
      economy.settleEscrowTransferInTx(
        'alice',
        'bob',
        5,
        'trade_transfer_out',
        'trade_transfer_in',
        'trade',
        '10',
        1,
      );
    })();
    expect(economy.getUser('bob')!.balance).toBe(12);

    // At balance 12, bonus is blocked by soft_cap
    const checkSoft = economy.checkBonusEligibility('bob');
    expect(checkSoft.eligible).toBe(false);
    expect(checkSoft.reason).toBe('soft_cap');
    const resSoft = db.transaction(() => economy.mintBonusInTx('bob', 4, 1))();
    expect(resSoft.eligible).toBe(false);
    expect(resSoft.reason).toBe('soft_cap');
    expect(economy.getUser('bob')!.balance).toBe(12);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('allows disabling BONUS_MONTHLY_CAP by setting it to null in config', () => {
    const uncappedConfig: EconomyConfig = { ...ECONOMY, BONUS_MONTHLY_CAP: null };
    const uncappedEconomy = new EconomyService(db, clock, uncappedConfig);
    uncappedEconomy.ensureUser('bob'); // 5

    for (let i = 1; i <= 4; i++) {
      const res = db.transaction(() => uncappedEconomy.mintBonusInTx('bob', i, 1))();
      expect(res.eligible).toBe(true);
    }
    expect(uncappedEconomy.getUser('bob')!.balance).toBe(9);
  });

  it('applies FLAKE_FINE when flaker has room above DEBT_FLOOR, otherwise 7-day lockout with no fine', () => {
    economy.ensureUser('req'); // 5
    economy.ensureUser('flaker'); // 5

    // Case 1: flaker has available 5 -> pays 1 fine to req
    const r1 = db.transaction(() => economy.applyFlakePenaltyInTx('flaker', 'req', 1, 1))();
    expect(r1.outcome).toBe('fine');
    expect(r1.fineAmount).toBe(1);
    expect(r1.lockedOutUntil).toBeNull();
    expect(economy.getUser('flaker')!.balance).toBe(4);
    expect(economy.getUser('req')!.balance).toBe(6);

    // Push flaker's available down to -2 via escrow lock of 6 (balance 4, locked 6 -> available -2)
    db.transaction(() => {
      economy.lockEscrowInTx('flaker', 6);
    })();
    expect(getAvailableBalance(economy.getUser('flaker')!)).toBe(-2);

    // Case 2: paying 1 fine would put available at -3 < -2 -> 7-day lockout instead, NO fine
    const r2 = db.transaction(() => economy.applyFlakePenaltyInTx('flaker', 'req', 2, 1))();
    expect(r2.outcome).toBe('lockout');
    expect(r2.fineAmount).toBe(0);
    expect(r2.lockedOutUntil).toBe(clock.now() + ECONOMY.FLAKE_LOCKOUT_MS);
    expect(economy.getUser('flaker')!.balance).toBe(4); // unchanged
    expect(economy.getUser('req')!.balance).toBe(6); // unchanged
    expect(isLockedOut(economy.getUser('flaker')!, clock.now())).toBe(true);

    // 6 days 23h later: still locked out
    clock.advance(ECONOMY.FLAKE_LOCKOUT_MS - 60_000);
    expect(economy.clearExpiredLockouts()).toEqual([]);
    expect(isLockedOut(economy.getUser('flaker')!, clock.now())).toBe(true);

    // 1 minute later (exact 7 days): lockout expires and clears
    clock.advance(60_000);
    expect(economy.clearExpiredLockouts()).toEqual(['flaker']);
    expect(isLockedOut(economy.getUser('flaker')!, clock.now())).toBe(false);
    expect(economy.getUser('flaker')!.locked_out_until).toBeNull();
  });

  it('burns tokens for perks and prevents burning into debt', () => {
    economy.ensureUser('u1'); // 5
    db.transaction(() => {
      economy.burnForPerkInTx('u1', 3, 1, 1);
    })();
    expect(economy.getUser('u1')!.balance).toBe(2);

    // Trying to burn 3 when available is 2 fails
    expect(() =>
      db.transaction(() => {
        economy.burnForPerkInTx('u1', 3, 2, 1);
      })(),
    ).toThrow(EconomyError);

    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('reconstructs balances exactly from ledger_events and detects drift in verifyConsistency', () => {
    economy.ensureUser('u1');
    expect(economy.verifyConsistency().ok).toBe(true);

    // Simulate corruption
    db.prepare('UPDATE users SET balance = 999 WHERE user_id = ?').run('u1');
    const report = economy.verifyConsistency();
    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      { userId: 'u1', kind: 'balance_mismatch', expected: 5, actual: 999 },
    ]);
  });
});
