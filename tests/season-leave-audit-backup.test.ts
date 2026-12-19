import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase, DB, getCurrentSeasonId } from '../src/db/database.js';
import { ECONOMY, loadPerks } from '../src/config.js';
import { EconomyService, isLockedOut } from '../src/services/economy.js';
import { TradeService } from '../src/services/trades.js';
import { WagerService } from '../src/services/wagers.js';
import { VoteService } from '../src/services/votes.js';
import { TickService } from '../src/services/tick.js';
import { PerkService } from '../src/services/perks.js';
import { SeasonService } from '../src/services/season.js';
import { AuditService } from '../src/services/audit.js';
import { maybeRunDailyBackup, runSqliteBackup } from '../src/services/backup.js';
import { FakeClock } from '../src/time.js';

const DAY = 24 * 60 * 60 * 1000;

describe('Season reset, member leave hook, admin audit, telemetry, and SQLite backups', () => {
  let db: DB;
  let clock: FakeClock;
  let economy: EconomyService;
  let trades: TradeService;
  let wagers: WagerService;
  let votes: VoteService;
  let tick: TickService;
  let perks: PerkService;
  let season: SeasonService;
  let audit: AuditService;
  let tmpDir: string;

  beforeEach(() => {
    clock = new FakeClock(Date.UTC(2026, 7, 1, 2, 0, 0)); // 2026-08-01 10:00 Manila
    db = openDatabase(':memory:', clock);
    economy = new EconomyService(db, clock, ECONOMY);
    trades = new TradeService(db, economy, clock, ECONOMY);
    wagers = new WagerService(db, economy, clock, ECONOMY);
    votes = new VoteService(db, economy, wagers, clock, ECONOMY);
    tick = new TickService(db, economy, wagers, votes, clock, ECONOMY);
    perks = new PerkService(db, economy, loadPerks(), clock, ECONOMY);
    season = new SeasonService(db, economy, clock, ECONOMY);
    audit = new AuditService(db, economy);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favor-tokens-backup-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('refuses season reset with open items, snapshots stats, resets balances to 5, clears lockouts, and is idempotent', () => {
    // Complete a favor & burn a perk
    const f1 = trades.createFavor({ requestorId: 'alice', acceptorId: 'bob', amount: 3, description: 'Fav1', isPrivate: false });
    if (!f1.ok) throw new Error();
    trades.acceptFavor(f1.data.id, 'bob');
    trades.confirmStart(f1.data.id, 'alice');
    trades.confirmStart(f1.data.id, 'bob');
    trades.markComplete(f1.data.id, 'bob');
    trades.confirmComplete(f1.data.id, 'alice');

    perks.redeemPerk({ userId: 'bob', perkName: 'veto-map-mode' });

    // Create a pending trade -> reset MUST be refused
    const open = trades.createFavor({ requestorId: 'alice', acceptorId: 'bob', amount: 1, description: 'Open', isPrivate: false });
    if (!open.ok) throw new Error();

    const blocked = season.executeSeasonReset(1);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.blockers.trades).toHaveLength(1);
    }

    // Cancel pending trade and give alice a lockout to verify reset clears it
    trades.cancelPending(open.data.id, 'alice');
    db.prepare('UPDATE users SET locked_out_until = ? WHERE user_id = ?').run(clock.now() + DAY, 'alice');
    expect(isLockedOut(economy.getUser('alice')!, clock.now())).toBe(true);

    // Execute Season 1 reset
    const res = season.executeSeasonReset(1);
    expect(res.ok).toBe(true);
    if (!res.ok || res.alreadyReset) throw new Error();
    expect(res.oldSeasonId).toBe(1);
    expect(res.newSeasonId).toBe(2);
    expect(getCurrentSeasonId(db)).toBe(2);
    expect(res.leaderboard.mostFavorsWinners.map((w) => w.userId)).toEqual(['bob']);
    expect(res.leaderboard.mostBurnedWinners.map((w) => w.userId)).toEqual(['bob']);

    // Verify balances reset to JOIN_GRANT (5), locks = 0, lockouts cleared
    expect(economy.getUser('alice')!.balance).toBe(ECONOMY.JOIN_GRANT);
    expect(economy.getUser('bob')!.balance).toBe(ECONOMY.JOIN_GRANT);
    expect(economy.getUser('alice')!.locked_out_until).toBeNull();
    expect(economy.verifyConsistency().ok).toBe(true);

    // Verify season_snapshots persisted
    const snaps = db.prepare('SELECT * FROM season_snapshots WHERE season_id = 1 ORDER BY user_id').all() as Array<{
      user_id: string;
      final_balance: number;
      is_favors_winner: number;
      is_burn_winner: number;
    }>;
    expect(snaps).toHaveLength(2);
    expect(snaps.find((s) => s.user_id === 'bob')!.final_balance).toBe(6); // 5 + 3 - 2 perk
    expect(snaps.find((s) => s.user_id === 'bob')!.is_favors_winner).toBe(1);

    // Idempotency: running reset for Season 1 again is a no-op!
    const dup = season.executeSeasonReset(1);
    expect(dup.ok && dup.alreadyReset).toBe(true);
    expect(getCurrentSeasonId(db)).toBe(2);
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('voids open trades/wagers, returns stayer escrow, forgives debt, removes positive balance, and archives leaver', () => {
    // 1. Leaver with positive balance + open trade where stayer locked escrow + active wager
    const f = trades.createFavor({ requestorId: 'stayer', acceptorId: 'leaverPos', amount: 3, description: 'Work', isPrivate: false });
    if (!f.ok) throw new Error();
    trades.acceptFavor(f.data.id, 'leaverPos');

    const w = wagers.createWager({ creatorId: 'stayer', opponentId: 'leaverPos', amount: 2, description: 'Bet' });
    if (!w.ok) throw new Error();
    wagers.acceptWager(w.data.id, 'leaverPos');

    expect(economy.getUser('stayer')!.locked).toBe(5);
    expect(economy.getUser('leaverPos')!.locked).toBe(2);

    const leave1 = season.handleMemberLeave('leaverPos');
    expect(leave1.archived).toBe(true);
    expect(leave1.voidedTradeIds).toEqual([f.data.id]);
    expect(leave1.voidedWagerIds).toEqual([w.data.id]);
    expect(leave1.removedBalance).toBe(5);
    expect(leave1.forgivenDebt).toBe(0);

    // Stayer's escrow returned cleanly
    expect(economy.getUser('stayer')!.locked).toBe(0);
    expect(economy.getUser('stayer')!.balance).toBe(5);
    // Leaver archived with balance 0 (removed from circulation)
    expect(economy.getUser('leaverPos')!.archived).toBe(1);
    expect(economy.getUser('leaverPos')!.balance).toBe(0);
    expect(economy.getUser('leaverPos')!.locked).toBe(0);

    // 2. Leaver in debt (-2) -> debt forgiven
    const f2 = trades.createFavor({ requestorId: 'leaverDebt', acceptorId: 'stayer', amount: 7, description: 'Big favor', isPrivate: false });
    if (!f2.ok) throw new Error();
    trades.acceptFavor(f2.data.id, 'stayer');
    trades.confirmStart(f2.data.id, 'leaverDebt');
    trades.confirmStart(f2.data.id, 'stayer');
    trades.markComplete(f2.data.id, 'stayer');
    trades.confirmComplete(f2.data.id, 'leaverDebt');
    expect(economy.getUser('leaverDebt')!.balance).toBe(-2);

    const leave2 = season.handleMemberLeave('leaverDebt');
    expect(leave2.forgivenDebt).toBe(2);
    expect(leave2.removedBalance).toBe(0);
    expect(economy.getUser('leaverDebt')!.balance).toBe(0);
    expect(economy.getUser('leaverDebt')!.archived).toBe(1);

    // Balances STILL reconstruct 100% from ledger_events!
    expect(economy.verifyConsistency().ok).toBe(true);
  });

  it('flags reciprocal net-zero pairs and unusual title activity in silent admin audit + captures daily telemetry', () => {
    const complete = (req: string, acc: string, amount: number) => {
      const f = trades.createFavor({ requestorId: req, acceptorId: acc, amount, description: 'Quick', isPrivate: false });
      if (!f.ok) throw new Error();
      trades.acceptFavor(f.data.id, acc);
      trades.confirmStart(f.data.id, req);
      trades.confirmStart(f.data.id, acc);
      trades.markComplete(f.data.id, acc); // completed immediately (<5min)
      trades.confirmComplete(f.data.id, req);
    };

    // Ping-pong net-zero pair (alice <-> bob)
    complete('alice', 'bob', 2);
    complete('bob', 'alice', 2);
    complete('alice', 'bob', 1);
    complete('alice', 'bob', 1);

    // Trigger daily snapshot via tick
    const tickRes = tick.runTick();
    expect(tickRes.dailySnapshotTaken).toBe('2026-08-01');

    const report = audit.runAudit();
    expect(report.consistency.ok).toBe(true);
    expect(report.reciprocalPairs).toHaveLength(1);
    expect(report.reciprocalPairs[0]!.userA).toBe('alice');
    expect(report.reciprocalPairs[0]!.userB).toBe('bob');
    expect(report.unusualTitleActivity.some((f) => f.kind === 'rapid_completion')).toBe(true);
    expect(report.unusualTitleActivity.some((f) => f.kind === 'high_capped_ratio')).toBe(true);
    expect(report.telemetry.dailySnapshotDays).toBe(1);
  });

  it('creates valid SQLite backups via better-sqlite3 backup API and keeps only the last 14', async () => {
    economy.ensureUser('alice');

    // Create 16 daily backups across 16 days
    for (let d = 1; d <= 16; d++) {
      const name = `favor-tokens-2026-08-${String(d).padStart(2, '0')}.db`;
      await runSqliteBackup(db, tmpDir, name, 14);
    }

    const remaining = fs.readdirSync(tmpDir).sort();
    expect(remaining).toHaveLength(14);
    expect(remaining[0]).toBe('favor-tokens-2026-08-03.db');
    expect(remaining[13]).toBe('favor-tokens-2026-08-16.db');

    // Verify backup file is a valid readable SQLite DB containing alice
    const backupDb = new Database(path.join(tmpDir, remaining[13]!), { readonly: true });
    const row = backupDb.prepare('SELECT balance FROM users WHERE user_id = ?').get('alice') as { balance: number };
    expect(row.balance).toBe(5);
    backupDb.close();

    // Daily backup helper runs once per Manila date
    const d1 = await maybeRunDailyBackup(db, tmpDir, clock, 14);
    expect(d1.ran).toBe(true);
    const d1Again = await maybeRunDailyBackup(db, tmpDir, clock, 14);
    expect(d1Again.ran).toBe(false);
  });
});
