import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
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
  buildHelpButtons,
  buildHelpEmbed,
  buildTradeButtons,
  buildTradeEmbed,
  buildWagerButtons,
  buildWagerEmbed,
  HelpTab,
} from '../embeds.js';
import { buildNoticeEmbed, THEME, tokensText } from '../theme.js';
import { logger } from '../../logger.js';

export async function handleRequestCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  const target = interaction.options.getUser('user', true);
  const amount = interaction.options.getInteger('amount', true);
  const description = interaction.options.getString('description', true);
  const isPrivate = interaction.options.getBoolean('private', true);

  if (target.bot) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t request a favor from a bot.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (target.id === interaction.user.id) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t request a favor from yourself.', 'error', undefined, e)],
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
    await interaction.reply({
      embeds: [buildNoticeEmbed('couldn’t create favor', res.message, 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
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

    const dmEmbed = buildTradeEmbed(trade, true, e);
    const dmRows = buildTradeButtons(trade, target.id);
    const dmRes = await trySendDm(ctx.client, ctx.economy, target.id, {
      content: `${e.butterfly} <@${interaction.user.id}> sent you a **private favor** request!`,
      embeds: [dmEmbed],
      components: dmRows,
    });

    if (dmRes.ok && dmRes.messageId) {
      ctx.trades.setMessageIds(trade.id, { dmMessageId: dmRes.messageId });
      await interaction.editReply({
        embeds: [
          buildNoticeEmbed(
            `private favor #${trade.id} sent`,
            [
              `sent to <@${target.id}> via DM and added to their \`/favor inbox\`.`,
              `╰ **${tokensText(amount)}** put on hold until it wraps up.`,
            ].join('\n'),
            'success',
            'private · hidden from #favor-ledger, but if disputed, details are shown privately to eligible voters',
            e,
          ),
        ],
      });
      return;
    }

    const switchRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildCustomId('trade_public', trade.id))
        .setLabel('Switch to Public')
        .setStyle(ButtonStyle.Primary),
    );
    await interaction.editReply({
      embeds: [
        buildNoticeEmbed(
          `private favor #${trade.id} created (DM blocked)`,
          [
            `placed in <@${target.id}>’s \`/favor inbox\` (**${tokensText(amount)}** put on hold).`,
            `╰ couldn’t DM them (${dmRes.cannotDm ? 'their DMs are closed' : 'DM delivery failed'}).`,
            `╰ tap **Switch to Public** below or tell them to check \`/favor inbox\`.`,
          ].join('\n'),
          'warn',
          'private · if disputed, details are shown privately to eligible voters',
          e,
        ),
      ],
      components: [switchRow],
    });
    return;
  }

  const embed = buildTradeEmbed(trade, false, e);
  const rows = buildTradeButtons(trade);
  const replyMsg = await interaction.reply({
    content: `<@${target.id}>`,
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
  const e = ctx.emojis;
  const userId = interaction.user.id;
  ctx.economy.ensureUser(userId);

  const openTrades = ctx.trades.listOpenTradesForUser(userId);
  const openWagers = ctx.wagers.listOpenWagersForUser(userId);

  if (openTrades.length === 0 && openWagers.length === 0) {
    await interaction.reply({
      embeds: [
        buildNoticeEmbed(
          'your inbox is clear',
          `no open favors, bounties, or wagers right now.\n╰ try \`/favor request\`, \`/favor bounty\`, or \`/favor wager\` to start one ${e.heart}`,
          'info',
          undefined,
          e,
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const embeds: EmbedBuilder[] = [];
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  for (const trade of openTrades) {
    if (embeds.length < 10) {
      embeds.push(buildTradeEmbed(trade, trade.is_private === 1, e));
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
      embeds.push(buildWagerEmbed(wager, e));
    }
    if (rows.length < 5) {
      const wagerRows = buildWagerButtons(wager, userId);
      for (const r of wagerRows) {
        if (rows.length < 5) rows.push(r);
      }
    }
  }

  const totalCount = openTrades.length + openWagers.length;
  const header =
    totalCount > embeds.length
      ? `${e.star} showing **${embeds.length}** of **${totalCount}** open deals`
      : `${e.star} you have **${totalCount}** open deal${totalCount === 1 ? '' : 's'}`;

  await interaction.reply({
    content: header,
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
  const embed = buildBalanceEmbed(
    user,
    monthlyBonuses,
    now,
    ctx.cfg,
    interaction.user.displayAvatarURL({ size: 128 }),
    ctx.emojis,
  );
  await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

export async function handleSetupCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const user = ctx.economy.ensureUser(interaction.user.id);
  const dmRes = await trySendDm(ctx.client, ctx.economy, interaction.user.id, {
    embeds: [
      buildNoticeEmbed(
        'test DM connected',
        `you’re all set! you’ll get private favor alerts and auto-timer reminders here ${e.heart}\n╰ \`/favor inbox\` is always the source of truth.`,
        'success',
        undefined,
        e,
      ),
    ],
  });

  const refreshed = ctx.economy.getUser(interaction.user.id) ?? user;
  const toggleBtn = new ButtonBuilder()
    .setCustomId(buildCustomId('setup_nick_optout', '0'))
    .setLabel(
      refreshed.nickname_opt_out ? 'Allow Nickname Perk on Me' : 'Opt Out of Nickname Perk',
    )
    .setStyle(refreshed.nickname_opt_out ? ButtonStyle.Primary : ButtonStyle.Secondary);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(toggleBtn);
  const botAvatar = ctx.client.user?.displayAvatarURL({ size: 128 });

  const embed = new EmbedBuilder()
    .setColor(THEME.SKY)
    .setTitle(`↳ ˚ setup complete ${e.star}`)
    .setDescription(
      [
        dmRes.ok
          ? `${e.heart} test DM delivered — your DMs are **on**!`
          : `${e.butterfly} couldn’t deliver a test DM — your DMs are **off** *(you can still do everything in \`/favor inbox\`)*`,
        '',
        `01 · ${e.teddy} **wallet:** **${tokensText(refreshed.balance)}**`,
        `02 · ${e.bow} **nickname perk:** \`${refreshed.nickname_opt_out ? 'opted out' : 'allowed'}\``,
      ].join('\n'),
    )
    .setFooter({ text: 'use /favor help anytime for a quick guide' });

  if (botAvatar) embed.setThumbnail(botAvatar);

  await interaction.editReply({
    embeds: [embed],
    components: [row],
  });
}

export async function handleHelpCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const botAvatar = ctx.client.user?.displayAvatarURL({ size: 128 });
  const embed = buildHelpEmbed('basics', ctx.perks, ctx.cfg, botAvatar, ctx.emojis);
  const rows = buildHelpButtons('basics');
  await interaction.reply({
    embeds: [embed],
    components: rows,
    flags: MessageFlags.Ephemeral,
  });
}

export async function handleHelpButton(
  interaction: ButtonInteraction,
  tabId: string,
  ctx: BotContext,
): Promise<void> {
  const tab: HelpTab =
    tabId === 'deals' || tabId === 'perks' || tabId === 'rules' ? tabId : 'basics';
  const botAvatar = ctx.client.user?.displayAvatarURL({ size: 128 });
  const embed = buildHelpEmbed(tab, ctx.perks, ctx.cfg, botAvatar, ctx.emojis);
  const rows = buildHelpButtons(tab);
  await interaction.update({ embeds: [embed], components: rows });
}
