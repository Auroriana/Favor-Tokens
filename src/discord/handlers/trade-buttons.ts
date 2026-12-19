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
import { logger } from '../../logger.js';

export async function handleSetupButton(
  interaction: ButtonInteraction,
  ctx: BotContext,
): Promise<void> {
  const user = ctx.economy.ensureUser(interaction.user.id);
  const nextOptOut = user.nickname_opt_out === 0;
  ctx.economy.setNicknameOptOut(interaction.user.id, nextOptOut);

  const toggleBtn = new ButtonBuilder()
    .setCustomId(buildCustomId('setup_nick_optout', '0'))
    .setLabel(nextOptOut ? 'Re-enable Nickname Perk on Me' : 'Opt Out of Nickname Perk')
    .setStyle(nextOptOut ? ButtonStyle.Success : ButtonStyle.Secondary);

  await interaction.update({
    content: `Nickname perk preference updated: **${nextOptOut ? 'Opted Out' : 'Allowed'}**.`,
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(toggleBtn)],
  });
}

export async function handleTradeButton(
  interaction: ButtonInteraction,
  action: string,
  tradeId: number,
  ctx: BotContext,
): Promise<void> {
  const actorId = interaction.user.id;

  if (action === 'trade_public') {
    const res = ctx.trades.switchToPublic(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    const embed = buildTradeEmbed(trade, false);
    const rows = buildTradeButtons(trade);
    const channel = interaction.channel;
    if (channel && 'send' in channel) {
      const posted = await (channel as TextChannel).send({
        content: `<@${trade.acceptor_id}>, <@${trade.requestor_id}> switched Favor #${trade.id} to public!`,
        embeds: [embed],
        components: rows,
      });
      ctx.trades.setMessageIds(trade.id, { channelId: posted.channelId, messageId: posted.id });
    }
    await interaction.reply({
      content: `Favor #${trade.id} is now public and posted in this channel.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'trade_accept') {
    const res = ctx.trades.acceptFavor(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Favor #${trade.id} accepted! Both <@${trade.requestor_id}> and <@${trade.acceptor_id}> must press **Confirm Start** within 72h.`,
    );
    if (trade.is_private === 1) {
      await trySendDm(ctx.client, ctx.economy, trade.requestor_id, {
        content: `<@${trade.acceptor_id}> accepted your private Favor #${trade.id}! Both parties must press **Confirm Start** in \`/favor inbox\` or below.`,
        embeds: [buildTradeEmbed(trade, true)],
        components: buildTradeButtons(trade, trade.requestor_id),
      });
    }
    return;
  }

  if (action === 'trade_claim') {
    const res = ctx.trades.claimBounty(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Bounty #${trade.id} claimed by <@${actorId}>! Both parties must press **Confirm Start** within 72h.`,
    );
    return;
  }

  if (action === 'trade_decline') {
    const res = ctx.trades.declineFavor(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateTradeMessageOrReply(
      interaction,
      res.data,
      `Favor #${res.data.id} declined. Escrow (${res.data.amount} token(s)) refunded to <@${res.data.requestor_id}>.`,
    );
    return;
  }

  if (action === 'trade_cancel') {
    const res = ctx.trades.cancelPending(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateTradeMessageOrReply(
      interaction,
      res.data,
      `${res.data.kind === 'bounty' ? 'Bounty' : 'Favor'} #${res.data.id} cancelled. Escrow refunded.`,
    );
    return;
  }

  if (action === 'trade_start') {
    const res = ctx.trades.confirmStart(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const { trade, bothConfirmed } = res.data;
    const msg = bothConfirmed
      ? `Both parties confirmed start! Trade #${trade.id} is now **Started** (7-day timeout).`
      : `<@${actorId}> confirmed start for Trade #${trade.id}. Waiting for the other party.`;
    await updateTradeMessageOrReply(interaction, trade, msg);
    if (trade.is_private === 1) {
      const other = actorId === trade.requestor_id ? trade.acceptor_id : trade.requestor_id;
      if (other) {
        await trySendDm(ctx.client, ctx.economy, other, {
          content: msg,
          embeds: [buildTradeEmbed(trade, true)],
          components: buildTradeButtons(trade, other),
        });
      }
    }
    return;
  }

  if (action === 'trade_cancel_prestart') {
    const res = ctx.trades.cancelPreStart(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateTradeMessageOrReply(
      interaction,
      res.data,
      `Trade #${res.data.id} cancelled pre-start by <@${actorId}>. Escrow refunded.`,
    );
    return;
  }

  if (action === 'trade_complete') {
    const res = ctx.trades.markComplete(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    const msg = `<@${actorId}> marked Trade #${trade.id} complete! <@${trade.requestor_id}> has 48h to Confirm or Dispute (silence = auto-complete).`;
    await updateTradeMessageOrReply(interaction, trade, msg);
    if (trade.is_private === 1) {
      await trySendDm(ctx.client, ctx.economy, trade.requestor_id, {
        content: msg,
        embeds: [buildTradeEmbed(trade, true)],
        components: buildTradeButtons(trade, trade.requestor_id),
      });
    }
    return;
  }

  if (action === 'trade_confirm') {
    const res = ctx.trades.confirmComplete(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Trade #${trade.id} completed! **${trade.amount}** token(s) transferred to <@${trade.acceptor_id}>.`,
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
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const { trade, voteId } = res.data;
    const vote = ctx.votes.getVote(voteId)!;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Trade #${trade.id} has been **Disputed**. Group vote #${voteId} is now open for 48h.`,
    );
    await postDisputeVotePublicly(ctx, vote.id, trade.channel_id ?? ctx.env.ledgerChannelId, trade);
    return;
  }

  if (action === 'trade_flake') {
    const res = ctx.trades.claimFlake(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    const msg = `<@${actorId}> claimed a flake on Trade #${trade.id}. <@${trade.acceptor_id}> has 24h to Accept or Contest (silence = flaked).`;
    await updateTradeMessageOrReply(interaction, trade, msg);
    if (trade.is_private === 1 && trade.acceptor_id) {
      await trySendDm(ctx.client, ctx.economy, trade.acceptor_id, {
        content: msg,
        embeds: [buildTradeEmbed(trade, true)],
        components: buildTradeButtons(trade, trade.acceptor_id),
      });
    }
    return;
  }

  if (action === 'trade_flake_accept') {
    const res = ctx.trades.acceptFlake(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const { trade, penalty } = res.data;
    const penText =
      penalty.outcome === 'fine'
        ? `Flake fine of **${penalty.fineAmount}** token paid to <@${trade.requestor_id}>.`
        : `Could not pay fine above debt floor — **${ctx.cfg.FLAKE_LOCKOUT_DAYS}-day lockout** applied.`;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Trade #${trade.id} marked **Flaked**. Escrow refunded to <@${trade.requestor_id}>. ${penText}`,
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
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const { trade, voteId } = res.data;
    const vote = ctx.votes.getVote(voteId)!;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Flake claim on Trade #${trade.id} contested! Group vote #${voteId} is now open for 48h.`,
    );
    await postDisputeVotePublicly(ctx, vote.id, trade.channel_id ?? ctx.env.ledgerChannelId, trade);
    return;
  }

  if (action === 'trade_cancel_after') {
    const res = ctx.trades.cancelAfterStart(tradeId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const trade = res.data;
    await updateTradeMessageOrReply(
      interaction,
      trade,
      `Trade #${trade.id} cancelled after start by requestor — <@${trade.acceptor_id}> paid **${trade.amount}** token(s) in full.`,
    );
    await ctx.ledger?.postTradeOutcome(trade);
    return;
  }

  await interaction.reply({ content: 'Unknown trade action.', flags: MessageFlags.Ephemeral });
}

async function updateTradeMessageOrReply(
  interaction: ButtonInteraction,
  trade: ReturnType<BotContext['trades']['getTrade']> & object,
  summary: string,
): Promise<void> {
  const isEphemeral = interaction.message.flags.has(MessageFlags.Ephemeral);
  const embed = buildTradeEmbed(trade, trade.is_private === 1);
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
    const embed = buildVoteEmbed(vote, {}, 0, { trade }, ctx.cfg);
    const rows = buildVoteButtons(vote, trade.is_private === 1);
    const msg = await (channel as TextChannel).send({
      content: `A dispute vote (#${vote.id}) has been opened! Eligible members, please vote within 48h.`,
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
