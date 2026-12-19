import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  MessageFlags,
  TextChannel,
} from 'discord.js';
import { BotContext, countEligibleVoters } from '../context.js';
import { buildCustomId } from '../custom-ids.js';
import { trySendDm } from '../dm.js';
import {
  buildTradeButtons,
  buildTradeEmbed,
  buildVoteButtons,
  buildVoteEmbed,
} from '../embeds.js';
import { buildNoticeEmbed, tokensText } from '../theme.js';
import { logger } from '../../logger.js';

export async function handleSetupButton(
  interaction: ButtonInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  const user = ctx.economy.ensureUser(interaction.user.id);
  const nextOptOut = user.nickname_opt_out === 0;
  ctx.economy.setNicknameOptOut(interaction.user.id, nextOptOut);

  const toggleBtn = new ButtonBuilder()
    .setCustomId(buildCustomId('setup_nick_optout', '0'))
    .setLabel(nextOptOut ? 'Allow Nickname Perk on Me' : 'Opt Out of Nickname Perk')
    .setStyle(nextOptOut ? ButtonStyle.Primary : ButtonStyle.Secondary);

  await interaction.update({
    embeds: [
      buildNoticeEmbed(
        'preference saved',
        `${e.bow} nickname perk on you is now **${nextOptOut ? 'opted out' : 'allowed'}**.`,
        'success',
        undefined,
        e,
      ),
    ],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(toggleBtn)],
  });
}

export async function handleTradeButton(
  interaction: ButtonInteraction,
  action: string,
  tradeId: number,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  const actorId = interaction.user.id;

  if (action === 'trade_public') {
    const res = ctx.trades.switchToPublic(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    const embed = buildTradeEmbed(trade, false, e);
    const rows = buildTradeButtons(trade);
    const channel = interaction.channel;
    if (channel && 'send' in channel) {
      const posted = await (channel as TextChannel).send({
        content: `<@${trade.acceptor_id}>`,
        embeds: [embed],
        components: rows,
      });
      ctx.trades.setMessageIds(trade.id, { channelId: posted.channelId, messageId: posted.id });
    }
    await interaction.reply({
      embeds: [
        buildNoticeEmbed(
          `favor #${trade.id} is now public`,
          'posted in this channel so they can accept it directly.',
          'success',
          undefined,
          e,
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'trade_accept') {
    const res = ctx.trades.acceptFavor(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `${e.star} favor #${trade.id} accepted — both <@${trade.requestor_id}> and <@${trade.acceptor_id}> need to tap **Confirm Start** within 72h.`,
      ctx,
    );
    if (trade.is_private === 1) {
      await trySendDm(ctx.client, ctx.economy, trade.requestor_id, {
        content: `${e.heart} <@${trade.acceptor_id}> accepted your private favor #${trade.id}! tap **Confirm Start** below or in \`/favor inbox\`.`,
        embeds: [buildTradeEmbed(trade, true, e)],
        components: buildTradeButtons(trade, trade.requestor_id),
      });
    }
    return;
  }

  if (action === 'trade_claim') {
    const res = ctx.trades.claimBounty(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `${e.whale} bounty #${trade.id} claimed by <@${actorId}>! both sides need to tap **Confirm Start** within 72h.`,
      ctx,
    );
    return;
  }

  if (action === 'trade_decline') {
    const res = ctx.trades.declineFavor(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateTradeMessageOrReply(
      interaction,
      res.data,
      `favor #${res.data.id} declined · **${tokensText(res.data.amount)}** returned to <@${res.data.requestor_id}>.`,
      ctx,
    );
    return;
  }

  if (action === 'trade_cancel') {
    const res = ctx.trades.cancelPending(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateTradeMessageOrReply(
      interaction,
      res.data,
      `${res.data.kind === 'bounty' ? 'bounty' : 'favor'} #${res.data.id} cancelled · **${tokensText(res.data.amount)}** returned.`,
      ctx,
    );
    return;
  }

  if (action === 'trade_start') {
    const res = ctx.trades.confirmStart(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const { trade, bothConfirmed } = res.data;
    const msg = bothConfirmed
      ? `${e.heart} both confirmed! trade #${trade.id} is now **in progress** *(7-day timer)*.`
      : `${e.star} <@${actorId}> is ready to start trade #${trade.id} — waiting for the other person.`;
    await updateTradeMessageOrReply(interaction, trade, msg, ctx);
    if (trade.is_private === 1) {
      const other = actorId === trade.requestor_id ? trade.acceptor_id : trade.requestor_id;
      if (other) {
        await trySendDm(ctx.client, ctx.economy, other, {
          content: msg,
          embeds: [buildTradeEmbed(trade, true, e)],
          components: buildTradeButtons(trade, other),
        });
      }
    }
    return;
  }

  if (action === 'trade_cancel_prestart') {
    const res = ctx.trades.cancelPreStart(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateTradeMessageOrReply(
      interaction,
      res.data,
      `trade #${res.data.id} cancelled before starting by <@${actorId}> · tokens returned.`,
      ctx,
    );
    return;
  }

  if (action === 'trade_complete') {
    const res = ctx.trades.markComplete(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    const msg = `${e.star} <@${actorId}> marked trade #${trade.id} done! <@${trade.requestor_id}> has 48h to confirm or dispute *(no reply = auto-paid)*.`;
    await updateTradeMessageOrReply(interaction, trade, msg, ctx);
    if (trade.is_private === 1) {
      await trySendDm(ctx.client, ctx.economy, trade.requestor_id, {
        content: msg,
        embeds: [buildTradeEmbed(trade, true, e)],
        components: buildTradeButtons(trade, trade.requestor_id),
      });
    }
    return;
  }

  if (action === 'trade_confirm') {
    const res = ctx.trades.confirmComplete(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `${e.heart} trade #${trade.id} completed! **${tokensText(trade.amount)}** sent to <@${trade.acceptor_id}>.`,
      ctx,
    );
    await ctx.ledger?.postTradeOutcome(trade);
    return;
  }

  if (action === 'trade_dispute') {
    const tradePre = ctx.trades.getTrade(tradeId);
    const excluded = tradePre
      ? [tradePre.requestor_id, ...(tradePre.acceptor_id ? [tradePre.acceptor_id] : [])]
      : [];
    const guild = interaction.guild ?? (await ctx.client.guilds.fetch(ctx.env.guildId));
    const eligibleCount = await countEligibleVoters(guild, excluded);

    const res = ctx.trades.disputeCompletion(tradeId, actorId, eligibleCount);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('can’t open dispute', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const { trade, voteId } = res.data;
    const vote = ctx.votes.getVote(voteId)!;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `${e.wing} trade #${trade.id} is now **disputed** · group vote #${voteId} is open for 48h.`,
      ctx,
    );
    await postDisputeVotePublicly(ctx, vote.id, trade.channel_id ?? ctx.env.ledgerChannelId, trade);
    return;
  }

  if (action === 'trade_flake') {
    const res = ctx.trades.claimFlake(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    const msg = `${e.wing} <@${actorId}> claimed a flake on trade #${trade.id} · <@${trade.acceptor_id}> has 24h to accept or contest *(no reply = flaked)*.`;
    await updateTradeMessageOrReply(interaction, trade, msg, ctx);
    if (trade.is_private === 1 && trade.acceptor_id) {
      await trySendDm(ctx.client, ctx.economy, trade.acceptor_id, {
        content: msg,
        embeds: [buildTradeEmbed(trade, true, e)],
        components: buildTradeButtons(trade, trade.acceptor_id),
      });
    }
    return;
  }

  if (action === 'trade_flake_accept') {
    const res = ctx.trades.acceptFlake(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const { trade, penalty } = res.data;
    const penText =
      penalty.outcome === 'fine'
        ? `**${tokensText(penalty.fineAmount)}** flake fine paid to <@${trade.requestor_id}>.`
        : `**${ctx.cfg.FLAKE_LOCKOUT_DAYS}-day lockout** applied *(couldn’t pay fine above ${ctx.cfg.DEBT_FLOOR})*.`;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `trade #${trade.id} marked **flaked** · tokens returned to <@${trade.requestor_id}>. ${penText}`,
      ctx,
    );
    await ctx.ledger?.postTradeOutcome(trade, penText);
    return;
  }

  if (action === 'trade_flake_contest') {
    const tradePre = ctx.trades.getTrade(tradeId);
    const excluded = tradePre
      ? [tradePre.requestor_id, ...(tradePre.acceptor_id ? [tradePre.acceptor_id] : [])]
      : [];
    const guild = interaction.guild ?? (await ctx.client.guilds.fetch(ctx.env.guildId));
    const eligibleCount = await countEligibleVoters(guild, excluded);

    const res = ctx.trades.contestFlake(tradeId, actorId, eligibleCount);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('can’t open dispute', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const { trade, voteId } = res.data;
    const vote = ctx.votes.getVote(voteId)!;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `${e.wing} flake claim contested! group vote #${voteId} is open for 48h.`,
      ctx,
    );
    await postDisputeVotePublicly(ctx, vote.id, trade.channel_id ?? ctx.env.ledgerChannelId, trade);
    return;
  }

  if (action === 'trade_cancel_after') {
    const res = ctx.trades.cancelAfterStart(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `trade #${trade.id} cancelled after start · <@${trade.acceptor_id}> paid **${tokensText(trade.amount)}** in full.`,
      ctx,
    );
    await ctx.ledger?.postTradeOutcome(trade);
    return;
  }

  await interaction.reply({
    embeds: [buildNoticeEmbed('unknown action', 'that button action isn’t recognized.', 'error', undefined, e)],
    flags: MessageFlags.Ephemeral,
  });
}

async function updateTradeMessageOrReply(
  interaction: ButtonInteraction,
  trade: NonNullable<ReturnType<BotContext['trades']['getTrade']>>,
  summary: string,
  ctx: BotContext,
): Promise<void> {
  const isEphemeral = interaction.message.flags.has(MessageFlags.Ephemeral);
  const embed = buildTradeEmbed(trade, trade.is_private === 1, ctx.emojis);
  const rows = buildTradeButtons(trade, isEphemeral ? interaction.user.id : undefined);

  if (isEphemeral) {
    await interaction.reply({
      content: summary,
      embeds: [embed],
      components: rows,
      flags: MessageFlags.Ephemeral,
    });
  } else {
    await interaction.update({
      content: summary,
      embeds: [embed],
      components: rows,
    });
  }
}

async function postDisputeVotePublicly(
  ctx: BotContext,
  voteId: number,
  targetChannelId: string,
  trade: NonNullable<ReturnType<BotContext['trades']['getTrade']>>,
): Promise<void> {
  const vote = ctx.votes.getVote(voteId);
  if (!vote) return;
  try {
    const channel = await ctx.client.channels.fetch(targetChannelId);
    if (!channel || !('send' in channel)) return;
    const embed = buildVoteEmbed(vote, {}, 0, { trade }, ctx.cfg, ctx.emojis);
    const rows = buildVoteButtons(vote, trade.is_private === 1);
    const msg = await (channel as TextChannel).send({
      embeds: [embed],
      components: rows,
    });
    ctx.votes.setMessageId(vote.id, msg.channelId, msg.id);
  } catch (err) {
    logger.error('post_dispute_vote_failed', {
      voteId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
