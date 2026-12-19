import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
} from 'discord.js';
import { BotContext } from '../context.js';
import { buildCustomId } from '../custom-ids.js';
import { trySendDm } from '../dm.js';
import {
  buildBalanceEmbed,
  buildTradeButtons,
  buildTradeEmbed,
  buildWagerButtons,
  buildWagerEmbed,
} from '../embeds.js';
import { logger } from '../../logger.js';

export async function handleRequestCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const target = interaction.options.getUser('user', true);
  const amount = interaction.options.getInteger('amount', true);
  const description = interaction.options.getString('description', true);
  const isPrivate = interaction.options.getBoolean('private', true);

  if (target.bot) {
    await interaction.reply({
      content: 'You cannot request a favor from a bot.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (target.id === interaction.user.id) {
    await interaction.reply({
      content: 'You cannot request a favor from yourself.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const res = ctx.trades.createFavor({
    requestorId: interaction.user.id,
    acceptorId: target.id,
    amount,
    description,
    isPrivate,
    channelId: interaction.channelId,
  });

  if (!res.ok) {
    await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
    return;
  }

  const trade = res.data;
  logger.info('favor_created', {
    tradeId: trade.id,
    requestorId: trade.requestor_id,
    acceptorId: trade.acceptor_id,
    amount: trade.amount,
    isPrivate: trade.is_private === 1,
  });

  if (isPrivate) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const dmEmbed = buildTradeEmbed(trade, true);
    const dmRows = buildTradeButtons(trade, target.id);
    const dmRes = await trySendDm(ctx.client, ctx.economy, target.id, {
      content: `You have a new **private favor** request from <@${interaction.user.id}>. (Warning: if this trade is ever disputed, its details will be revealed to eligible voters.)`,
      embeds: [dmEmbed],
      components: dmRows,
    });

    if (dmRes.ok && dmRes.messageId) {
      ctx.trades.setMessageIds(trade.id, { dmMessageId: dmRes.messageId });
      await interaction.editReply({
        content:
          `Private Favor #${trade.id} sent to <@${target.id}> via DM and added to their \`/favor inbox\` (${amount} token(s) locked in escrow).\n` +
          `⚠️ **Privacy note:** Private favors are hidden from the public ledger, but if disputed, task details and parties are revealed to eligible voters.`,
      });
      return;
    }

    // DM failed (50007 or unreachable): notify requestor ephemerally + offer Switch to public button.
    const switchRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildCustomId('trade_public', trade.id))
        .setLabel('Switch to Public')
        .setStyle(ButtonStyle.Primary),
    );
    await interaction.editReply({
      content:
        `Private Favor #${trade.id} created (${amount} token(s) locked in escrow), and placed in <@${target.id}>'s \`/favor inbox\`, ` +
        `but I could not DM them (${dmRes.cannotDm ? 'their DMs are closed — Discord error 50007' : 'DM delivery failed'}).\n` +
        `You can switch this favor to public below, or let them know to check \`/favor inbox\`.\n` +
        `⚠️ **Privacy note:** If a private favor is disputed, details are revealed to eligible voters.`,
      components: [switchRow],
    });
    return;
  }

  // Public favor
  const embed = buildTradeEmbed(trade, false);
  const rows = buildTradeButtons(trade);
  const replyMsg = await interaction.reply({
    content: `<@${target.id}>, <@${interaction.user.id}> requested a favor!`,
    embeds: [embed],
    components: rows,
    fetchReply: true,
  });
  ctx.trades.setMessageIds(trade.id, { channelId: interaction.channelId, messageId: replyMsg.id });
}

export async function handleInboxCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const userId = interaction.user.id;
  ctx.economy.ensureUser(userId);

  const openTrades = ctx.trades.listOpenTradesForUser(userId);
  const openWagers = ctx.wagers.listOpenWagersForUser(userId);

  if (openTrades.length === 0 && openWagers.length === 0) {
    await interaction.reply({
      content: 'Your inbox is empty — no pending, active, or awaiting-action favors, bounties, or wagers.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const embeds: EmbedBuilder[] = [];
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  for (const trade of openTrades) {
    if (embeds.length < 10) {
      embeds.push(buildTradeEmbed(trade, trade.is_private === 1));
    }
    if (rows.length < 5) {
      const tradeRows = buildTradeButtons(trade, userId);
      for (const r of tradeRows) {
        if (rows.length < 5) rows.push(r);
      }
    }
  }

  for (const wager of openWagers) {
    if (embeds.length < 10) {
      embeds.push(buildWagerEmbed(wager));
    }
    if (rows.length < 5) {
      const wagerRows = buildWagerButtons(wager, userId);
      for (const r of wagerRows) {
        if (rows.length < 5) rows.push(r);
      }
    }
  }

  const totalCount = openTrades.length + openWagers.length;
  const note =
    totalCount > embeds.length
      ? `Showing ${embeds.length} of ${totalCount} open items. Resolve items above to view the rest.`
      : `You have **${totalCount}** open item(s) in your inbox:`;

  await interaction.reply({
    content: note,
    embeds,
    components: rows,
    flags: MessageFlags.Ephemeral,
  });
}

export async function handleBalanceCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const user = ctx.economy.ensureUser(interaction.user.id);
  const now = ctx.clock.now();
  const monthlyBonuses = ctx.economy.getMonthlyBonusCount(user.user_id, now);
  const embed = buildBalanceEmbed(user, monthlyBonuses, now, ctx.cfg);
  await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

export async function handleSetupCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const user = ctx.economy.ensureUser(interaction.user.id);
  const dmRes = await trySendDm(
    ctx.client,
    ctx.economy,
    interaction.user.id,
    'Favor Tokens test DM succeeded! You will receive notifications for private favors and reminders here. Your `/favor inbox` is always the source of truth.',
  );

  const refreshed = ctx.economy.getUser(interaction.user.id) ?? user;
  const toggleBtn = new ButtonBuilder()
    .setCustomId(buildCustomId('setup_nick_optout', '0'))
    .setLabel(
      refreshed.nickname_opt_out ? 'Re-enable Nickname Perk on Me' : 'Opt Out of Nickname Perk',
    )
    .setStyle(refreshed.nickname_opt_out ? ButtonStyle.Success : ButtonStyle.Secondary);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(toggleBtn);

  const statusMsg = dmRes.ok
    ? 'Test DM delivered! Your DM status is recorded as **enabled**.'
    : 'Could not deliver a test DM (your DMs appear disabled for this server). Your DM status is recorded as **disabled** — you can still manage everything via `/favor inbox`.';

  await interaction.editReply({
    content:
      `${statusMsg}\n` +
      `Balance: **${refreshed.balance}** token(s) | Nickname perk opt-out: **${refreshed.nickname_opt_out ? 'Opted Out' : 'Allowed'}**`,
    components: [row],
  });
}
