import { Interaction, MessageFlags } from 'discord.js';
import { BotContext } from './context.js';
import { parseCustomId } from './custom-ids.js';
import {
  handleBalanceCommand,
  handleHelpButton,
  handleHelpCommand,
  handleInboxCommand,
  handleRequestCommand,
  handleSetupCommand,
} from './handlers/core.js';
import { handleSetupButton, handleTradeButton } from './handlers/trade-buttons.js';
import {
  handleBountyCommand,
  handlePerkCommand,
  handlePerkNicknameModal,
  handleWagerButton,
  handleWagerCommand,
} from './handlers/bounty-wager-perk.js';
import { handleBonusCommand, handleVoteButton } from './handlers/bonus-vote.js';
import { handleLeaderboardCommand } from './handlers/leaderboard.js';
import {
  handleAdminAuditCommand,
  handleSeasonResetButton,
  handleSeasonResetCommand,
} from './handlers/admin.js';
import { buildNoticeEmbed } from './theme.js';
import { logger } from '../logger.js';

export async function routeInteraction(interaction: Interaction, ctx: BotContext): Promise<void> {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName !== 'favor') return;
      const sub = interaction.options.getSubcommand();
      switch (sub) {
        case 'request':
          await handleRequestCommand(interaction, ctx);
          return;
        case 'bounty':
          await handleBountyCommand(interaction, ctx);
          return;
        case 'wager':
          await handleWagerCommand(interaction, ctx);
          return;
        case 'perk':
          await handlePerkCommand(interaction, ctx);
          return;
        case 'bonus':
          await handleBonusCommand(interaction, ctx);
          return;
        case 'inbox':
          await handleInboxCommand(interaction, ctx);
          return;
        case 'balance':
          await handleBalanceCommand(interaction, ctx);
          return;
        case 'leaderboard':
          await handleLeaderboardCommand(interaction, ctx);
          return;
        case 'setup':
          await handleSetupCommand(interaction, ctx);
          return;
        case 'help':
          await handleHelpCommand(interaction, ctx);
          return;
        case 'season-reset':
          await handleSeasonResetCommand(interaction, ctx);
          return;
        case 'admin-audit':
          await handleAdminAuditCommand(interaction, ctx);
          return;
        default:
          await interaction.reply({
            embeds: [buildNoticeEmbed('unknown command', 'try `/favor help` to see all commands.', 'error', undefined, ctx.emojis)],
            flags: MessageFlags.Ephemeral,
          });
          return;
      }
    }

    if (interaction.isButton()) {
      const parsed = parseCustomId(interaction.customId);
      if (!parsed) return;

      if (parsed.action === 'help') {
        await handleHelpButton(interaction, parsed.id, ctx);
        return;
      }
      if (parsed.action === 'setup_nick_optout') {
        await handleSetupButton(interaction, ctx);
        return;
      }
      if (parsed.action.startsWith('trade_')) {
        const tradeId = Number(parsed.id);
        if (!Number.isInteger(tradeId)) return;
        await handleTradeButton(interaction, parsed.action, tradeId, ctx);
        return;
      }
      if (parsed.action.startsWith('wager_')) {
        const wagerId = Number(parsed.id);
        if (!Number.isInteger(wagerId)) return;
        await handleWagerButton(interaction, parsed.action, wagerId, ctx);
        return;
      }
      if (parsed.action.startsWith('vote_')) {
        const voteId = Number(parsed.id);
        if (!Number.isInteger(voteId)) return;
        await handleVoteButton(interaction, parsed.action, voteId, parsed.extra, ctx);
        return;
      }
      if (parsed.action === 'reset_step1' || parsed.action === 'reset_step2') {
        const seasonId = Number(parsed.id);
        if (!Number.isInteger(seasonId)) return;
        await handleSeasonResetButton(interaction, parsed.action, seasonId, ctx);
        return;
      }
      return;
    }

    if (interaction.isModalSubmit()) {
      const parsed = parseCustomId(interaction.customId);
      if (!parsed) return;
      if (parsed.action === 'perk_nick_modal') {
        await handlePerkNicknameModal(interaction, parsed.id, ctx);
      }
    }
  } catch (err) {
    logger.error('interaction_error', {
      type: interaction.type,
      userId: interaction.user.id,
      error: err instanceof Error ? err.message : String(err),
    });
    if (interaction.isRepliable()) {
      const embed = buildNoticeEmbed(
        'something went wrong',
        'an unexpected error happened while handling that action. try again in a second.',
        'error',
        undefined,
        ctx.emojis,
      );
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ embeds: [embed], flags: MessageFlags.Ephemeral });
        } else {
          await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
        }
      } catch {
        // ignore reply failure
      }
    }
  }
}
