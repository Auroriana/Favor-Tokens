import { Client, Guild } from 'discord.js';
import { EconomyConfig, EnvConfig, PerkDefinition } from '../config.js';
import { DB } from '../db/database.js';
import { Clock } from '../time.js';
import { EconomyService } from '../services/economy.js';
import { TradeRow, TradeService } from '../services/trades.js';
import { WagerRow, WagerService } from '../services/wagers.js';
import { VoteRow, VoteService } from '../services/votes.js';
import { TickService } from '../services/tick.js';
import { PerkService } from '../services/perks.js';
import { EmojiPalette } from './emojis.js';

export interface LedgerPoster {
  postTradeOutcome(trade: TradeRow, extra?: string): Promise<void>;
  postWagerOutcome(wager: WagerRow): Promise<void>;
  postPerkBurn(params: {
    userId: string;
    perkName: string;
    cost: number;
    targetUserId?: string;
    detail?: string;
  }): Promise<void>;
  postBonusOutcome(vote: VoteRow): Promise<void>;
  postSeasonReset(summary: string): Promise<void>;
}

export interface BotContext {
  client: Client;
  db: DB;
  clock: Clock;
  cfg: EconomyConfig;
  env: EnvConfig;
  perks: PerkDefinition[];
  economy: EconomyService;
  trades: TradeService;
  wagers: WagerService;
  votes: VoteService;
  tick: TickService;
  perksService: PerkService;
  emojis: EmojiPalette;
  ledger?: LedgerPoster;
}

export async function countEligibleVoters(
  guild: Guild | null,
  excludedUserIds: string[],
): Promise<number> {
  if (!guild) return 0;
  const members =
    guild.members.cache.size >= guild.memberCount
      ? guild.members.cache
      : await guild.members.fetch();
  const excluded = new Set(excludedUserIds);
  let count = 0;
  for (const member of members.values()) {
    if (member.user.bot) continue;
    if (excluded.has(member.id)) continue;
    count++;
  }
  return count;
}

export function isAdminMember(memberRoles: { cache: { has(id: string): boolean } } | string[] | null, adminRoleId: string): boolean {
  if (!memberRoles) return false;
  if (Array.isArray(memberRoles)) {
    return memberRoles.includes(adminRoleId);
  }
  return memberRoles.cache.has(adminRoleId);
}
