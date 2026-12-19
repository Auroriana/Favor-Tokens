import { TextChannel } from 'discord.js';
import { BotContext } from './context.js';
import { trySendDm } from './dm.js';
import { buildTradeEmbed, buildVoteEmbed, buildWagerEmbed } from './embeds.js';
import { buildNoticeEmbed } from './theme.js';
import { formatDiscordTimestamp } from '../time.js';
import { maybeRunDailyBackup } from '../services/backup.js';
import { logger } from '../logger.js';

export async function runBackgroundTick(ctx: BotContext): Promise<void> {
  const result = ctx.tick.runTick();

  // 1. Ledger notifications for auto-completed, uncontested flaked, voided trades
  for (const t of result.autoCompletedTrades) {
    await ctx.ledger?.postTradeOutcome(t);
    await disableTradeMessage(ctx, t);
  }
  for (const { trade, penalty } of result.uncontestedFlakedTrades) {
    const penText =
      penalty.outcome === 'fine'
        ? `Flake fine of ${penalty.fineAmount} token paid`
        : `${ctx.cfg.FLAKE_LOCKOUT_DAYS}-day lockout applied`;
    await ctx.ledger?.postTradeOutcome(trade, penText);
    await disableTradeMessage(ctx, trade);
  }
  for (const t of result.voidedStartedTrades) {
    await ctx.ledger?.postTradeOutcome(t);
    await disableTradeMessage(ctx, t);
  }
  for (const t of [...result.expiredPendingTrades, ...result.expiredNoStartTrades]) {
    await disableTradeMessage(ctx, t);
  }

  // 2. Wager expirations & auto-confirmations
  for (const w of result.expiredPostedWagers) {
    await disableWagerMessage(ctx, w);
  }
  for (const w of result.autoConfirmedWagers) {
    await ctx.ledger?.postWagerOutcome(w);
    await disableWagerMessage(ctx, w);
  }

  // 3. Resolved votes (bonuses and disputes)
  for (const ev of result.resolvedVotes) {
    const { vote, counts, totalVotes, trade, wager, flakePenalty } = ev;
    if (vote.vote_type === 'bonus') {
      await ctx.ledger?.postBonusOutcome(vote);
    } else if (vote.vote_type === 'trade_dispute' && trade) {
      const extra = flakePenalty
        ? flakePenalty.outcome === 'fine'
          ? `Flake fine of ${flakePenalty.fineAmount} token paid`
          : `${ctx.cfg.FLAKE_LOCKOUT_DAYS}-day lockout applied`
        : undefined;
      await ctx.ledger?.postTradeOutcome(trade, extra);
      await disableTradeMessage(ctx, trade);
    } else if (vote.vote_type === 'wager_dispute' && wager) {
      await ctx.ledger?.postWagerOutcome(wager);
      await disableWagerMessage(ctx, wager);
    }

    // Update vote message to closed state
    if (vote.channel_id && vote.message_id) {
      try {
        const ch = await ctx.client.channels.fetch(vote.channel_id);
        if (ch && 'messages' in ch) {
          const msg = await (ch as TextChannel).messages.fetch(vote.message_id);
          await msg.edit({
            embeds: [buildVoteEmbed(vote, counts, totalVotes, { trade, wager }, ctx.cfg, ctx.emojis)],
            components: [],
          });
        }
      } catch (err) {
        logger.debug('vote_message_update_skipped', {
          voteId: vote.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 4. Deliver due reminders (each reminder was already atomically marked sent_at in DB)
  for (const rem of result.dueReminders) {
    const deadlineText = formatDiscordTimestamp(rem.expires_at, 'R');
    const actionLabel =
      rem.kind === 'completion_confirm'
        ? `trade #${rem.target_id} will **auto-complete** ${deadlineText} unless you confirm or dispute.`
        : rem.kind === 'flake_response'
          ? `trade #${rem.target_id} flake claim will **auto-confirm** ${deadlineText} unless you accept or contest.`
          : `wager #${rem.target_id} winner report will **auto-confirm** ${deadlineText} unless you confirm or contest.`;

    const reminderEmbed = buildNoticeEmbed(
      'reminder · action needed',
      `${actionLabel}\n╰ open \`/favor inbox\` to respond`,
      'warn',
      undefined,
      ctx.emojis,
    );

    const dmRes = await trySendDm(ctx.client, ctx.economy, rem.user_id, {
      embeds: [reminderEmbed],
    });

    // If DM failed and item is NOT private, gently ping in its channel without leaking any private text
    if (!dmRes.ok && !rem.is_private && rem.channel_id) {
      try {
        const ch = await ctx.client.channels.fetch(rem.channel_id);
        if (ch && 'send' in ch) {
          await (ch as TextChannel).send({
            content: `<@${rem.user_id}>`,
            embeds: [reminderEmbed],
          });
        }
      } catch {
        // ignore channel ping failure
      }
    }
  }

  // 5. Revert expired 7-day nicknames
  if (result.dueNicknameReverts.length > 0) {
    try {
      const guild = await ctx.client.guilds.fetch(ctx.env.guildId);
      for (const rev of result.dueNicknameReverts) {
        try {
          const member = await guild.members.fetch(rev.target_user_id);
          if (member.manageable && member.id !== guild.ownerId) {
            await member.setNickname(
              rev.previous_nickname,
              'Favor Tokens: 7-day nickname perk expired',
            );
          }
        } catch (err) {
          logger.warn('nickname_revert_failed', {
            perkUsageId: rev.id,
            targetUserId: rev.target_user_id,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          ctx.tick.markNicknameReverted(rev.id);
        }
      }
    } catch (err) {
      logger.error('guild_fetch_failed_for_revert', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 6. Daily SQLite backup (keeps last 14)
  try {
    await maybeRunDailyBackup(ctx.db, ctx.env.backupDir, ctx.clock, ctx.cfg.BACKUP_RETENTION_COUNT);
  } catch (err) {
    logger.error('daily_backup_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function disableTradeMessage(
  ctx: BotContext,
  trade: NonNullable<ReturnType<BotContext['trades']['getTrade']>>,
): Promise<void> {
  if (trade.is_private === 1 || !trade.channel_id || !trade.message_id) return;
  try {
    const ch = await ctx.client.channels.fetch(trade.channel_id);
    if (ch && 'messages' in ch) {
      const msg = await (ch as TextChannel).messages.fetch(trade.message_id);
      await msg.edit({ embeds: [buildTradeEmbed(trade, false, ctx.emojis)], components: [] });
    }
  } catch {
    // ignore deleted/uneditable messages
  }
}

async function disableWagerMessage(
  ctx: BotContext,
  wager: NonNullable<ReturnType<BotContext['wagers']['getWager']>>,
): Promise<void> {
  if (!wager.channel_id || !wager.message_id) return;
  try {
    const ch = await ctx.client.channels.fetch(wager.channel_id);
    if (ch && 'messages' in ch) {
      const msg = await (ch as TextChannel).messages.fetch(wager.message_id);
      await msg.edit({ embeds: [buildWagerEmbed(wager, ctx.emojis)], components: [] });
    }
  } catch {
    // ignore deleted/uneditable messages
  }
}
