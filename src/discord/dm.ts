import { Client, DiscordAPIError, MessageCreateOptions } from 'discord.js';
import { EconomyService } from '../services/economy.js';
import { logger } from '../logger.js';

export const DISCORD_CANNOT_DM_ERROR = 50007;

export interface DmResult {
  ok: boolean;
  cannotDm: boolean;
  messageId?: string;
}

export async function trySendDm(
  client: Client,
  economy: EconomyService,
  userId: string,
  payload: string | MessageCreateOptions,
): Promise<DmResult> {
  try {
    const user = await client.users.fetch(userId);
    const msg = await user.send(payload);
    economy.setDmStatus(userId, 'enabled');
    return { ok: true, cannotDm: false, messageId: msg.id };
  } catch (err) {
    const is50007 = err instanceof DiscordAPIError && err.code === DISCORD_CANNOT_DM_ERROR;
    if (is50007) {
      economy.setDmStatus(userId, 'disabled');
      logger.info('dm_blocked_50007', { userId });
      return { ok: false, cannotDm: true };
    }
    logger.warn('dm_send_failed', { userId, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, cannotDm: false };
  }
}
