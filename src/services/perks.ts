import { ECONOMY, EconomyConfig, PerkDefinition } from '../config.js';
import { DB, getCurrentSeasonId } from '../db/database.js';
import { Clock, getManilaPeriodBounds, systemClock } from '../time.js';
import { EconomyError, EconomyService, getAvailableBalance } from './economy.js';
import { ActionResult } from './trades.js';

export interface PerkUsageRow {
  id: number;
  season_id: number;
  user_id: string;
  perk_name: string;
  cost: number;
  target_user_id: string | null;
  previous_nickname: string | null;
  new_nickname: string | null;
  revert_at: number | null;
  reverted_at: number | null;
  created_at: number;
}

export interface CooldownCheck {
  ok: boolean;
  usedCount: number;
  maxUses: number;
  resetsAt: number | null;
}

export class PerkService {
  private readonly db: DB;
  private readonly economy: EconomyService;
  private readonly perksByName: Map<string, PerkDefinition>;
  private readonly clock: Clock;
  private readonly cfg: EconomyConfig;

  constructor(
    db: DB,
    economy: EconomyService,
    perks: PerkDefinition[],
    clock: Clock = systemClock,
    cfg: EconomyConfig = ECONOMY,
  ) {
    this.db = db;
    this.economy = economy;
    this.perksByName = new Map(perks.map((p) => [p.name, p]));
    this.clock = clock;
    this.cfg = cfg;
  }

  getPerk(name: string): PerkDefinition | undefined {
    return this.perksByName.get(name);
  }

  checkCooldown(userId: string, perk: PerkDefinition, atMs: number = this.clock.now()): CooldownCheck {
    if (!perk.cooldown) {
      return { ok: true, usedCount: 0, maxUses: Infinity, resetsAt: null };
    }
    const { startMs, endMs } = getManilaPeriodBounds(perk.cooldown.period, atMs);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM perks_used
         WHERE user_id = ? AND perk_name = ? AND created_at >= ? AND created_at < ?`,
      )
      .get(userId, perk.name, startMs, endMs) as { cnt: number };

    return {
      ok: row.cnt < perk.cooldown.maxUses,
      usedCount: row.cnt,
      maxUses: perk.cooldown.maxUses,
      resetsAt: endMs,
    };
  }

  precheckRedeem(params: {
    userId: string;
    perkName: string;
    targetUserId?: string;
    targetManageable?: boolean;
    targetIsOwner?: boolean;
  }): ActionResult<PerkDefinition> {
    const perk = this.perksByName.get(params.perkName);
    if (!perk) {
      return { ok: false, code: 'UNKNOWN_PERK', message: `Unknown perk "${params.perkName}".` };
    }
    if (perk.requiresTarget) {
      if (!params.targetUserId) {
        return {
          ok: false,
          code: 'TARGET_REQUIRED',
          message: `The perk **${perk.name}** requires a target member.`,
        };
      }
      if (params.targetUserId === params.userId) {
        return { ok: false, code: 'SELF_TARGET', message: 'You cannot target yourself with this perk.' };
      }
      if (perk.name === 'set-nickname-1-week') {
        if (params.targetIsOwner) {
          return {
            ok: false,
            code: 'TARGET_UNMANAGEABLE',
            message: 'Cannot change the server owner’s nickname.',
          };
        }
        if (params.targetManageable === false) {
          return {
            ok: false,
            code: 'TARGET_UNMANAGEABLE',
            message: 'The bot cannot rename this member (their role is equal to or above the bot’s role).',
          };
        }
        const targetRow = this.economy.ensureUser(params.targetUserId);
        if (targetRow.nickname_opt_out === 1) {
          return {
            ok: false,
            code: 'TARGET_OPTED_OUT',
            message: 'That member has opted out of the nickname perk.',
          };
        }
      }
    }

    const user = this.economy.ensureUser(params.userId);
    const available = getAvailableBalance(user);
    if (available < perk.cost) {
      return {
        ok: false,
        code: 'INSUFFICIENT_AVAILABLE',
        message: `You need ${perk.cost} available token(s) to redeem **${perk.name}** (you have ${available}).`,
      };
    }

    const cd = this.checkCooldown(params.userId, perk);
    if (!cd.ok) {
      return {
        ok: false,
        code: 'COOLDOWN',
        message: `You have already used **${perk.name}** ${cd.usedCount}/${cd.maxUses} time(s) this ${perk.cooldown!.period}.`,
      };
    }

    return { ok: true, data: perk };
  }

  redeemPerk(params: {
    userId: string;
    perkName: string;
    targetUserId?: string;
    previousNickname?: string | null;
    newNickname?: string;
    targetManageable?: boolean;
    targetIsOwner?: boolean;
  }): ActionResult<PerkUsageRow> {
    const pre = this.precheckRedeem(params);
    if (!pre.ok) return pre;
    const perk = pre.data;

    const isNicknamePerk = perk.name === 'set-nickname-1-week';
    if (isNicknamePerk) {
      const trimmed = (params.newNickname ?? '').trim();
      if (!trimmed || trimmed.length > 32) {
        return {
          ok: false,
          code: 'INVALID_NICKNAME',
          message: 'Nickname must be between 1 and 32 characters.',
        };
      }
    }

    try {
      const usage = this.db.transaction(() => {
        const now = this.clock.now();
        const seasonId = getCurrentSeasonId(this.db);

        // Re-check cooldown inside transaction
        const cd = this.checkCooldown(params.userId, perk, now);
        if (!cd.ok) {
          throw new EconomyError(
            'COOLDOWN',
            `You have already used ${perk.name} ${cd.usedCount}/${cd.maxUses} time(s) this ${perk.cooldown!.period}.`,
          );
        }

        // Re-check opt-out inside transaction
        if (isNicknamePerk && params.targetUserId) {
          const target = this.economy.ensureUserInTx(params.targetUserId);
          if (target.nickname_opt_out === 1) {
            throw new EconomyError('TARGET_OPTED_OUT', 'That member has opted out of the nickname perk.');
          }
        }

        // Preserve original pre-perk nickname if target currently has an active nickname perk
        let originalPrevNick: string | null = params.previousNickname ?? null;
        if (isNicknamePerk && params.targetUserId) {
          const activeNick = this.db
            .prepare(
              `SELECT id, previous_nickname FROM perks_used
               WHERE target_user_id = ? AND revert_at IS NOT NULL AND reverted_at IS NULL
               ORDER BY id ASC LIMIT 1`,
            )
            .get(params.targetUserId) as { id: number; previous_nickname: string | null } | undefined;

          if (activeNick) {
            originalPrevNick = activeNick.previous_nickname;
            this.db
              .prepare(
                `UPDATE perks_used SET reverted_at = ?
                 WHERE target_user_id = ? AND revert_at IS NOT NULL AND reverted_at IS NULL`,
              )
              .run(now, params.targetUserId);
          }
        }

        const revertAt = isNicknamePerk
          ? now + (perk.durationDays ? perk.durationDays * 24 * 60 * 60 * 1000 : this.cfg.NICKNAME_PERK_DURATION_MS)
          : null;

        const info = this.db
          .prepare(
            `INSERT INTO perks_used (season_id, user_id, perk_name, cost, target_user_id, previous_nickname, new_nickname, revert_at, reverted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            seasonId,
            params.userId,
            perk.name,
            perk.cost,
            params.targetUserId ?? null,
            isNicknamePerk ? originalPrevNick : null,
            isNicknamePerk ? params.newNickname!.trim() : null,
            revertAt,
            now,
          );

        const usageId = Number(info.lastInsertRowid);
        this.economy.burnForPerkInTx(params.userId, perk.cost, usageId, seasonId);

        return this.db.prepare('SELECT * FROM perks_used WHERE id = ?').get(usageId) as PerkUsageRow;
      })();

      return { ok: true, data: usage };
    } catch (err) {
      if (err instanceof EconomyError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }
}
