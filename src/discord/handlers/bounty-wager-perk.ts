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
import { buildNoticeEmbed, tokensText } from '../theme.js';
import { logger } from '../../logger.js';

export async function handleBountyCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  const amount = interaction.options.getInteger('amount', true);
  const description = interaction.options.getString('description', true);

  const res = ctx.trades.createBounty({
    requestorId: interaction.user.id,
    amount,
    description,
    channelId: interaction.channelId,
  });

  if (!res.ok) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('couldn’t post bounty', res.message, 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const bounty = res.data;
  logger.info('bounty_created', { tradeId: bounty.id, requestorId: bounty.requestor_id, amount });

  const embed = buildTradeEmbed(bounty, false, e);
  const rows = buildTradeButtons(bounty);
  const replyMsg = await interaction.reply({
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
  const e = ctx.emojis;
  const opponent = interaction.options.getUser('user', true);
  const amount = interaction.options.getInteger('amount', true);
  const description = interaction.options.getString('description', true);

  if (opponent.bot) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t wager against a bot.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (opponent.id === interaction.user.id) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t wager against yourself.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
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
    await interaction.reply({
      embeds: [buildNoticeEmbed('couldn’t create wager', res.message, 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const wager = res.data;
  logger.info('wager_created', {
    wagerId: wager.id,
    creatorId: wager.creator_id,
    opponentId: wager.opponent_id,
    amount,
  });

  const embed = buildWagerEmbed(wager, e);
  const rows = buildWagerButtons(wager);
  const msg = await interaction.reply({
    content: `<@${opponent.id}>`,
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
  const e = ctx.emojis;
  const actorId = interaction.user.id;

  if (action === 'wager_accept') {
    const res = ctx.wagers.acceptWager(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `${e.wing} wager #${res.data.id} is **live**! both stakes (**${tokensText(res.data.amount)}** each) are on hold.`,
      ctx,
    );
    return;
  }

  if (action === 'wager_decline') {
    const res = ctx.wagers.declineWager(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `wager #${res.data.id} declined · stake returned to <@${res.data.creator_id}>.`,
      ctx,
    );
    return;
  }

  if (action === 'wager_cancel') {
    const res = ctx.wagers.cancelWager(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `wager #${res.data.id} cancelled · stake returned.`,
      ctx,
    );
    return;
  }

  if (action === 'wager_win_creator' || action === 'wager_win_opponent') {
    const wager = ctx.wagers.getWager(wagerId);
    if (!wager) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('not found', 'this wager could not be found.', 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const claimedWinner = action === 'wager_win_creator' ? wager.creator_id : wager.opponent_id;
    const res = ctx.wagers.reportWinner(wagerId, actorId, claimedWinner);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const otherId = actorId === wager.creator_id ? wager.opponent_id : wager.creator_id;
    await updateWagerMessage(
      interaction,
      res.data,
      `${e.star} <@${actorId}> reported <@${claimedWinner}> as winner · <@${otherId}> has 48h to confirm or contest *(no reply = auto-confirmed)*.`,
      ctx,
    );
    return;
  }

  if (action === 'wager_confirm') {
    const res = ctx.wagers.confirmWinner(wagerId, actorId);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('heads up', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await updateWagerMessage(
      interaction,
      res.data,
      `${e.heart} wager #${res.data.id} settled! <@${res.data.winner_id}> takes the **${res.data.amount * 2}-token** pot.`,
      ctx,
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
      await interaction.reply({
        embeds: [buildNoticeEmbed('can’t open dispute', res.message, res.alreadyHandled ? 'info' : 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const { wager, voteId } = res.data;
    const vote = ctx.votes.getVote(voteId)!;
    await updateWagerMessage(
      interaction,
      wager,
      `${e.wing} wager #${wager.id} is **disputed** · group vote #${voteId} is open for 48h.`,
      ctx,
    );
    try {
      const targetChannelId = wager.channel_id ?? interaction.channelId;
      const channel = await ctx.client.channels.fetch(targetChannelId);
      if (channel && 'send' in channel) {
        const msg = await (channel as TextChannel).send({
          embeds: [buildVoteEmbed(vote, {}, 0, { wager }, ctx.cfg, e)],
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

  await interaction.reply({
    embeds: [buildNoticeEmbed('unknown action', 'that wager action isn’t recognized.', 'error', undefined, e)],
    flags: MessageFlags.Ephemeral,
  });
}

async function updateWagerMessage(
  interaction: ButtonInteraction,
  wager: NonNullable<ReturnType<BotContext['wagers']['getWager']>>,
  summary: string,
  ctx: BotContext,
): Promise<void> {
  const isEphemeral = interaction.message.flags.has(MessageFlags.Ephemeral);
  const embed = buildWagerEmbed(wager, ctx.emojis);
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
  const e = ctx.emojis;
  const perkName = interaction.options.getString('name', true);
  const targetUser = interaction.options.getUser('target', false);

  if (targetUser?.bot) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t target a bot with a perk.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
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
        embeds: [buildNoticeEmbed('member not found', 'couldn’t find that member in this server.', 'error', undefined, e)],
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
    await interaction.reply({
      embeds: [buildNoticeEmbed('couldn’t redeem perk', pre.message, 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const perk = pre.data;

  if (perk.name === 'set-nickname-1-week' && targetUser) {
    const modal = new ModalBuilder()
      .setCustomId(buildCustomId('perk_nick_modal', targetUser.id))
      .setTitle(`Set Nickname (${tokensText(perk.cost)}, 7 days)`);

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
    await interaction.reply({
      embeds: [buildNoticeEmbed('couldn’t redeem perk', res.message, 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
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
    embeds: [
      buildNoticeEmbed(
        `perk redeemed · ${perk.name}`,
        `${e.bow} <@${interaction.user.id}> burned **${tokensText(perk.cost)}**${targetSuffix}\n╰ _${perk.description}_`,
        'success',
        undefined,
        e,
      ),
    ],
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
  const e = ctx.emojis;
  const newNick = interaction.fields.getTextInputValue('new_nickname').trim();
  if (!newNick || newNick.length > 32) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('invalid nickname', 'nickname must be between 1 and 32 characters.', 'error', undefined, e)],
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
      embeds: [buildNoticeEmbed('member left', 'that member is no longer in the server.', 'error', undefined, e)],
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
    await interaction.editReply({
      embeds: [buildNoticeEmbed('couldn’t redeem perk', pre.message, 'error', undefined, e)],
    });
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
      embeds: [
        buildNoticeEmbed(
          'couldn’t rename member',
          'Discord rejected the nickname change (check bot permissions / role order). no tokens were spent.',
          'error',
          undefined,
          e,
        ),
      ],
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
    try {
      await targetMember.setNickname(previousNickname, 'Favor Tokens rollback');
    } catch {
      // ignore rollback failure
    }
    await interaction.editReply({
      embeds: [buildNoticeEmbed('couldn’t redeem perk', res.message, 'error', undefined, e)],
    });
    return;
  }

  logger.info('nickname_perk_redeemed', {
    usageId: res.data.id,
    userId: interaction.user.id,
    targetUserId,
    cost: res.data.cost,
  });

  await interaction.editReply({
    embeds: [
      buildNoticeEmbed(
        'nickname changed · 7 days',
        `${e.bow} <@${interaction.user.id}> burned **${tokensText(res.data.cost)}** to rename <@${targetUserId}> to **${newNick}**\n╰ reverts automatically in 7 days`,
        'success',
        undefined,
        e,
      ),
    ],
  });

  await ctx.ledger?.postPerkBurn({
    userId: interaction.user.id,
    perkName: 'set-nickname-1-week',
    cost: res.data.cost,
    targetUserId,
    detail: `renamed to "${newNick}" for 7 days`,
  });
}
