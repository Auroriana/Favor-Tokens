import {
  ActionRowBuilder,
  ButtonInteraction,
  ChatInputCommandInteraction,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { BotContext, countEligibleVoters } from '../context.js';
import { buildCustomId } from '../custom-ids.js';
import {
  buildTradeButtons,
  buildTradeEmbed,
  buildVoteButtons,
  buildVoteEmbed,
  buildWagerButtons,
  buildWagerEmbed,
} from '../embeds.js';
import { logger } from '../../logger.js';

export async function handleBountyCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const amount = interaction.options.getInteger('amount', true);
  const description = interaction.options.getString('description', true);

  const res = ctx.trades.createBounty({
    requestorId: interaction.user.id,
    amount,
    description,
    channelId: interaction.channelId,
  });

  if (!res.ok) {
    await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
    return;
  }

  const bounty = res.data;
  logger.info('bounty_created', { tradeId: bounty.id, requestorId: bounty.requestor_id, amount });

  const embed = buildTradeEmbed(bounty, false);
  const rows = buildTradeButtons(bounty);
  const replyMsg = await interaction.reply({
    content: `<@${interaction.user.id}> posted an open **Bounty** for **${amount}** token(s)! First eligible member to press **Claim Bounty** takes it.`,
    embeds: [embed],
    components: rows,
    fetchReply: true,
  });
  ctx.trades.setMessageIds(bounty.id, { channelId: interaction.channelId, messageId: replyMsg.id });
}

export async function handleWagerCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const opponent = interaction.options.getUser('user', true);
  const amount = interaction.options.getInteger('amount', true);
  const description = interaction.options.getString('description', true);

  if (opponent.bot) {
    await interaction.reply({ content: 'You cannot wager against a bot.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (opponent.id === interaction.user.id) {
    await interaction.reply({ content: 'You cannot wager against yourself.', flags: MessageFlags.Ephemeral });
    return;
  }

  const res = ctx.wagers.createWager({
    creatorId: interaction.user.id,
    opponentId: opponent.id,
    amount,
    description,
    channelId: interaction.channelId,
  });

  if (!res.ok) {
    await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
    return;
  }

  const wager = res.data;
  logger.info('wager_created', {
    wagerId: wager.id,
    creatorId: wager.creator_id,
    opponentId: wager.opponent_id,
    amount,
  });

  const embed = buildWagerEmbed(wager);
  const rows = buildWagerButtons(wager);
  const msg = await interaction.reply({
    content: `<@${opponent.id}>, <@${interaction.user.id}> challenged you to a **${amount}-token** wager!`,
    embeds: [embed],
    components: rows,
    fetchReply: true,
  });
  ctx.wagers.setMessageId(wager.id, interaction.channelId, msg.id);
}

export async function handleWagerButton(
  interaction: ButtonInteraction,
  action: string,
  wagerId: number,
  ctx: BotContext,
): Promise<void> {
  const actorId = interaction.user.id;

  if (action === 'wager_accept') {
    const res = ctx.wagers.acceptWager(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `Wager #${res.data.id} is now **Active**! Both stakes (${res.data.amount} token(s) each) are locked.`,
    );
    return;
  }

  if (action === 'wager_decline') {
    const res = ctx.wagers.declineWager(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `Wager #${res.data.id} declined. Creator’s stake refunded.`,
    );
    return;
  }

  if (action === 'wager_cancel') {
    const res = ctx.wagers.cancelWager(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `Wager #${res.data.id} cancelled by creator. Stake refunded.`,
    );
    return;
  }

  if (action === 'wager_win_creator' || action === 'wager_win_opponent') {
    const wager = ctx.wagers.getWager(wagerId);
    if (!wager) {
      await interaction.reply({ content: 'Wager not found.', flags: MessageFlags.Ephemeral });
      return;
    }
    const claimedWinner = action === 'wager_win_creator' ? wager.creator_id : wager.opponent_id;
    const res = ctx.wagers.reportWinner(wagerId, actorId, claimedWinner);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const otherId = actorId === wager.creator_id ? wager.opponent_id : wager.creator_id;
    await updateWagerMessage(
      interaction,
      res.data,
      `<@${actorId}> reported <@${claimedWinner}> as the winner of Wager #${wager.id}. <@${otherId}> has 48h to Confirm or Contest (silence = auto-confirm).`,
    );
    return;
  }

  if (action === 'wager_confirm') {
    const res = ctx.wagers.confirmWinner(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `Wager #${res.data.id} confirmed! <@${res.data.winner_id}> takes the pot (**${res.data.amount * 2}** tokens total).`,
    );
    await ctx.ledger?.postWagerOutcome(res.data);
    return;
  }

  if (action === 'wager_contest') {
    const wagerPre = ctx.wagers.getWager(wagerId);
    const excluded = wagerPre ? [wagerPre.creator_id, wagerPre.opponent_id] : [];
    const guild = interaction.guild ?? (await ctx.client.guilds.fetch(ctx.env.guildId));
    const eligibleCount = await countEligibleVoters(guild, excluded);

    const res = ctx.wagers.contestWinner(wagerId, actorId, eligibleCount);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }
    const { wager, voteId } = res.data;
    const vote = ctx.votes.getVote(voteId)!;
    await updateWagerMessage(
      interaction,
      wager,
      `Wager #${wager.id} is **Disputed**! Group vote #${voteId} is open for 48h.`,
    );
    try {
      const targetChannelId = wager.channel_id ?? interaction.channelId;
      const channel = await ctx.client.channels.fetch(targetChannelId);
      if (channel && 'send' in channel) {
        const msg = await (channel as TextChannel).send({
          content: `A wager dispute vote (#${vote.id}) has opened! Eligible members, please vote within 48h.`,
          embeds: [buildVoteEmbed(vote, {}, 0, { wager }, ctx.cfg)],
          components: buildVoteButtons(vote, false),
        });
        ctx.votes.setMessageId(vote.id, msg.channelId, msg.id);
      }
    } catch (err) {
      logger.error('post_wager_dispute_failed', {
        voteId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  await interaction.reply({ content: 'Unknown wager action.', flags: MessageFlags.Ephemeral });
}

async function updateWagerMessage(
  interaction: ButtonInteraction,
  wager: NonNullable<ReturnType<BotContext['wagers']['getWager']>>,
  summary: string,
): Promise<void> {
  const isEphemeral = interaction.message.flags.has(MessageFlags.Ephemeral);
  const embed = buildWagerEmbed(wager);
  const rows = buildWagerButtons(wager, isEphemeral ? interaction.user.id : undefined);
  if (isEphemeral) {
    await interaction.reply({
      content: summary,
      embeds: [embed],
      components: rows,
      flags: MessageFlags.Ephemeral,
    });
  } else {
    await interaction.update({ content: summary, embeds: [embed], components: rows });
  }
}

export async function handlePerkCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const perkName = interaction.options.getString('name', true);
  const targetUser = interaction.options.getUser('target', false);

  if (targetUser?.bot) {
    await interaction.reply({ content: 'You cannot target a bot with a perk.', flags: MessageFlags.Ephemeral });
    return;
  }

  let targetManageable: boolean | undefined;
  let targetIsOwner: boolean | undefined;
  if (targetUser && interaction.guild) {
    try {
      const member =
        interaction.guild.members.cache.get(targetUser.id) ??
        (await interaction.guild.members.fetch(targetUser.id));
      targetIsOwner = member.id === interaction.guild.ownerId;
      targetManageable = member.manageable;
    } catch {
      await interaction.reply({
        content: 'Could not find that member in this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }

  const pre = ctx.perksService.precheckRedeem({
    userId: interaction.user.id,
    perkName,
    targetUserId: targetUser?.id,
    targetManageable,
    targetIsOwner,
  });

  if (!pre.ok) {
    await interaction.reply({ content: pre.message, flags: MessageFlags.Ephemeral });
    return;
  }

  const perk = pre.data;

  // For the nickname perk, prompt the user for the new nickname via modal
  if (perk.name === 'set-nickname-1-week' && targetUser) {
    const modal = new ModalBuilder()
      .setCustomId(buildCustomId('perk_nick_modal', targetUser.id))
      .setTitle(`Set Nickname (${perk.cost} tokens, 7 days)`);

    const nickInput = new TextInputBuilder()
      .setCustomId('new_nickname')
      .setLabel(`New nickname for ${targetUser.username} (1-32 chars)`)
      .setStyle(TextInputStyle.Short)
      .setMinLength(1)
      .setMaxLength(32)
      .setRequired(true);

    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(nickInput));
    await interaction.showModal(modal);
    return;
  }

  const res = ctx.perksService.redeemPerk({
    userId: interaction.user.id,
    perkName,
    targetUserId: targetUser?.id,
    targetManageable,
    targetIsOwner,
  });

  if (!res.ok) {
    await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
    return;
  }

  logger.info('perk_redeemed', {
    usageId: res.data.id,
    userId: interaction.user.id,
    perkName: perk.name,
    cost: perk.cost,
    targetUserId: targetUser?.id,
  });

  const targetSuffix = targetUser ? ` on <@${targetUser.id}>` : '';
  await interaction.reply({
    content: `<@${interaction.user.id}> burned **${perk.cost}** token(s) for perk **${perk.name}**${targetSuffix} — _${perk.description}_`,
  });

  await ctx.ledger?.postPerkBurn({
    userId: interaction.user.id,
    perkName: perk.name,
    cost: perk.cost,
    targetUserId: targetUser?.id,
  });
}

export async function handlePerkNicknameModal(
  interaction: ModalSubmitInteraction,
  targetUserId: string,
  ctx: BotContext,
): Promise<void> {
  const newNick = interaction.fields.getTextInputValue('new_nickname').trim();
  if (!newNick || newNick.length > 32) {
    await interaction.reply({
      content: 'Nickname must be between 1 and 32 characters.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply();

  const guild = interaction.guild ?? (await ctx.client.guilds.fetch(ctx.env.guildId));
  let targetMember;
  try {
    targetMember =
      guild.members.cache.get(targetUserId) ?? (await guild.members.fetch(targetUserId));
  } catch {
    await interaction.editReply({
      content: 'Target member is no longer in the server.',
    });
    return;
  }

  const targetIsOwner = targetMember.id === guild.ownerId;
  const targetManageable = targetMember.manageable;

  const pre = ctx.perksService.precheckRedeem({
    userId: interaction.user.id,
    perkName: 'set-nickname-1-week',
    targetUserId,
    targetManageable,
    targetIsOwner,
  });
  if (!pre.ok) {
    await interaction.editReply({ content: pre.message });
    return;
  }

  const previousNickname = targetMember.nickname ?? null;

  try {
    await targetMember.setNickname(
      newNick,
      `Favor Tokens perk redeemed by ${interaction.user.tag} (reverts in 7 days)`,
    );
  } catch (err) {
    logger.warn('nickname_perk_discord_error', {
      userId: interaction.user.id,
      targetUserId,
      error: err instanceof Error ? err.message : String(err),
    });
    await interaction.editReply({
      content: 'Discord rejected the nickname change (check bot permissions / role hierarchy). No tokens were burned.',
    });
    return;
  }

  const res = ctx.perksService.redeemPerk({
    userId: interaction.user.id,
    perkName: 'set-nickname-1-week',
    targetUserId,
    previousNickname,
    newNickname: newNick,
    targetManageable,
    targetIsOwner,
  });

  if (!res.ok) {
    // Rollback nickname if DB transaction rejected (e.g., concurrent spend)
    try {
      await targetMember.setNickname(previousNickname, 'Favor Tokens rollback');
    } catch {
      // ignore rollback failure
    }
    await interaction.editReply({ content: res.message });
    return;
  }

  logger.info('nickname_perk_redeemed', {
    usageId: res.data.id,
    userId: interaction.user.id,
    targetUserId,
    cost: res.data.cost,
  });

  await interaction.editReply({
    content: `<@${interaction.user.id}> burned **${res.data.cost}** token(s) to rename <@${targetUserId}> to **${newNick}** for 7 days!`,
  });

  await ctx.ledger?.postPerkBurn({
    userId: interaction.user.id,
    perkName: 'set-nickname-1-week',
    cost: res.data.cost,
    targetUserId,
    detail: `renamed to "${newNick}" for 7 days`,
  });
}
