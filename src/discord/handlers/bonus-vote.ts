import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
} from 'discord.js';
import { BotContext, countEligibleVoters } from '../context.js';
import { buildVoteButtons, buildVoteEmbed } from '../embeds.js';
import { logger } from '../../logger.js';

export async function handleBonusCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const beneficiary = interaction.options.getUser('user', true);
  const reason = interaction.options.getString('reason', true);

  if (beneficiary.bot) {
    await interaction.reply({
      content: 'You cannot propose a Group Bonus for a bot.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (beneficiary.id === interaction.user.id) {
    await interaction.reply({
      content: 'You cannot propose a Group Bonus for yourself.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guild = interaction.guild ?? (await ctx.client.guilds.fetch(ctx.env.guildId));
  const eligibleVoterCount = await countEligibleVoters(guild, [interaction.user.id, beneficiary.id]);

  const res = ctx.votes.createBonusVote({
    proposerId: interaction.user.id,
    beneficiaryId: beneficiary.id,
    reason,
    eligibleVoterCount,
    channelId: interaction.channelId,
  });

  if (!res.ok) {
    await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
    return;
  }

  const vote = res.data;
  logger.info('bonus_vote_created', {
    voteId: vote.id,
    proposerId: vote.proposer_id,
    beneficiaryId: vote.beneficiary_id,
  });

  const embed = buildVoteEmbed(vote, {}, 0, {}, ctx.cfg);
  const rows = buildVoteButtons(vote, false);
  const replyMsg = await interaction.reply({
    content: `<@${interaction.user.id}> proposed a **+${ctx.cfg.BONUS_AMOUNT} Group Bonus** for <@${beneficiary.id}>! Eligible members, please vote within 48h.`,
    embeds: [embed],
    components: rows,
    fetchReply: true,
  });
  ctx.votes.setMessageId(vote.id, interaction.channelId, replyMsg.id);
}

export async function handleVoteButton(
  interaction: ButtonInteraction,
  action: string,
  voteId: number,
  extra: string | undefined,
  ctx: BotContext,
): Promise<void> {
  const vote = ctx.votes.getVote(voteId);
  if (!vote) {
    await interaction.reply({ content: 'Vote not found.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (action === 'vote_evidence') {
    const excluded = ctx.votes.getExcludedUsers(vote);
    if (interaction.user.bot || excluded.includes(interaction.user.id)) {
      await interaction.reply({
        content: 'Only eligible voters (non-involved members) can view private dispute evidence.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (vote.vote_type !== 'trade_dispute' || !vote.ref_id) {
      await interaction.reply({
        content: 'No private trade evidence associated with this vote.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = ctx.trades.getTrade(vote.ref_id);
    if (!trade) {
      await interaction.reply({ content: 'Trade record not found.', flags: MessageFlags.Ephemeral });
      return;
    }

    const evidenceEmbed = new EmbedBuilder()
      .setTitle(`Private Dispute Evidence — Trade #${trade.id}`)
      .setColor(0xe74c3c)
      .addFields(
        { name: 'Requestor', value: `<@${trade.requestor_id}>`, inline: true },
        { name: 'Acceptor', value: trade.acceptor_id ? `<@${trade.acceptor_id}>` : '-', inline: true },
        { name: 'Amount', value: `${trade.amount} token(s)`, inline: true },
        { name: 'Task Description', value: trade.description },
      )
      .setFooter({ text: 'Shown ephemerally to eligible voters only.' });

    await interaction.reply({ embeds: [evidenceEmbed], flags: MessageFlags.Ephemeral });
    return;
  }

  if (action === 'vote_cast') {
    if (!extra) {
      await interaction.reply({ content: 'Missing vote choice.', flags: MessageFlags.Ephemeral });
      return;
    }

    const res = ctx.votes.castBallot(voteId, interaction.user.id, extra);
    if (!res.ok) {
      await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
      return;
    }

    const { vote: updatedVote, counts, total, changed } = res.data;
    const trade =
      updatedVote.vote_type === 'trade_dispute' && updatedVote.ref_id
        ? ctx.trades.getTrade(updatedVote.ref_id)
        : undefined;
    const wager =
      updatedVote.vote_type === 'wager_dispute' && updatedVote.ref_id
        ? ctx.wagers.getWager(updatedVote.ref_id)
        : undefined;

    const embed = buildVoteEmbed(updatedVote, counts, total, { trade, wager }, ctx.cfg);
    const rows = buildVoteButtons(updatedVote, trade?.is_private === 1);

    try {
      await interaction.message.edit({ embeds: [embed], components: rows });
    } catch {
      // ignore if message cannot be edited
    }

    await interaction.reply({
      content: changed
        ? `Your vote on #${voteId} was updated to **${extra.replace(/_/g, ' ')}**.`
        : `Your vote (**${extra.replace(/_/g, ' ')}**) on #${voteId} has been recorded.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.reply({ content: 'Unknown vote action.', flags: MessageFlags.Ephemeral });
}
