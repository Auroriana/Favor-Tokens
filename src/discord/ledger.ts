import { Client, TextChannel } from 'discord.js';
import { ECONOMY, EconomyConfig } from '../config.js';
import { LedgerPoster } from './context.js';
import { TradeRow } from '../services/trades.js';
import { WagerRow } from '../services/wagers.js';
import { VoteRow } from '../services/votes.js';
import {
  formatBonusLedgerMessage,
  formatPerkLedgerMessage,
  formatTradeLedgerMessage,
  formatWagerLedgerMessage,
} from '../services/ledger-format.js';
import { logger } from '../logger.js';

export class DiscordLedgerPoster implements LedgerPoster {
  private readonly client: Client;
  private readonly ledgerChannelId: string;
  private readonly cfg: EconomyConfig;

  constructor(client: Client, ledgerChannelId: string, cfg: EconomyConfig = ECONOMY) {
    this.client = client;
    this.ledgerChannelId = ledgerChannelId;
    this.cfg = cfg;
  }

  private async send(content: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(this.ledgerChannelId);
      if (!channel || !('send' in channel)) {
        logger.error('ledger_channel_unavailable', { ledgerChannelId: this.ledgerChannelId });
        return;
      }
      await (channel as TextChannel).send({ content, allowedMentions: { parse: [] } });
    } catch (err) {
      logger.error('ledger_post_failed', {
        ledgerChannelId: this.ledgerChannelId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async postTradeOutcome(trade: TradeRow, extra?: string): Promise<void> {
    const msg = formatTradeLedgerMessage(trade, extra);
    if (msg) await this.send(msg);
  }

  async postWagerOutcome(wager: WagerRow): Promise<void> {
    const msg = formatWagerLedgerMessage(wager);
    if (msg) await this.send(msg);
  }

  async postPerkBurn(params: {
    userId: string;
    perkName: string;
    cost: number;
    targetUserId?: string;
    detail?: string;
  }): Promise<void> {
    await this.send(formatPerkLedgerMessage(params));
  }

  async postBonusOutcome(vote: VoteRow): Promise<void> {
    const msg = formatBonusLedgerMessage(vote, this.cfg.BONUS_AMOUNT);
    if (msg) await this.send(msg);
  }

  async postSeasonReset(summary: string): Promise<void> {
    await this.send(summary);
  }
}
