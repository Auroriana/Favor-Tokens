import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
} from 'discord.js';
import { BotContext, countEligibleVoters } from '../context.js';
import { buildVoteButtons, buildVoteEmbed } from '../embeds.js';
import { buildNoticeEmbed, THEME, tokensText } from '../theme.js';
import { logger } from '../../logger.js';

export async function handleBonusCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  const beneficiary = interaction.options.getUser('user', true);
  const reason = interaction.options.getString('reason', true);

  if (beneficiary.bot) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t propose a group bonus for a bot.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (beneficiary.id === interaction.user.id) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('can’t do that', 'you can’t nominate yourself for a group bonus.', 'error', undefined, e)],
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
    await interaction.reply({
      embeds: [buildNoticeEmbed('bonus skipped', res.message, 'warn', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const vote = res.data;
  logger.info('bonus_vote_created', {
    voteId: vote.id,
    proposerId: vote.proposer_id,
    beneficiaryId: vote.beneficiary_id,
  });

  const embed = buildVoteEmbed(vote, {}, 0, {}, ctx.cfg, e);
  const rows = buildVoteButtons(vote, false);
  const replyMsg = await interaction.reply({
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
  const e = ctx.emojis;
  const vote = ctx.votes.getVote(voteId);
  if (!vote) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('vote not found', 'that vote no longer exists.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (action === 'vote_evidence') {
    const excluded = ctx.votes.getExcludedUsers(vote);
    if (interaction.user.bot || excluded.includes(interaction.user.id)) {
      await interaction.reply({
        embeds: [
          buildNoticeEmbed(
            'voters only',
            'only eligible voters (members not involved in the deal) can view private dispute evidence.',
            'warn',
            undefined,
            e,
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (vote.vote_type !== 'trade_dispute' || !vote.ref_id) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('no evidence', 'no private trade evidence is attached to this vote.', 'info', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const trade = ctx.trades.getTrade(vote.ref_id);
    if (!trade) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('not found', 'trade record not found.', 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const evidenceEmbed = new EmbedBuilder()
      .setTitle(`${e.butterfly} private dispute evidence · trade #${trade.id}`)
      .setColor(THEME.INDIGO)
      .setDescription(
        [
          `<@${trade.requestor_id}> → ${trade.acceptor_id ? `<@${trade.acceptor_id}>` : '_none_'}  ·  **${tokensText(trade.amount)}**`,
          `> ${trade.description}`,
        ].join('\n'),
      )
      .setFooter({ text: 'shown privately to eligible voters only' });

    await interaction.reply({ embeds: [evidenceEmbed], flags: MessageFlags.Ephemeral });
    return;
  }

  if (action === 'vote_cast') {
    if (!extra) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('missing choice', 'invalid vote button.', 'error', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const res = ctx.votes.castBallot(voteId, interaction.user.id, extra);
    if (!res.ok) {
      await interaction.reply({
        embeds: [buildNoticeEmbed('can’t vote', res.message, res.alreadyHandled ? 'info' : 'warn', undefined, e)],
        flags: MessageFlags.Ephemeral,
      });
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

    const embed = buildVoteEmbed(updatedVote, counts, total, { trade, wager }, ctx.cfg, e);
    const rows = buildVoteButtons(updatedVote, trade?.is_private === 1);

    try {
      await interaction.message.edit({ embeds: [embed], components: rows });
    } catch {
      // ignore if message cannot be edited
    }

    const choiceLabel = extra.replace(/_/g, ' ');
    await interaction.reply({
      embeds: [
        buildNoticeEmbed(
          changed ? 'vote updated' : 'vote counted',
          `your vote on #${voteId} is set to **${choiceLabel}**.`,
          'success',
          undefined,
          e,
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.reply({
    embeds: [buildNoticeEmbed('unknown action', 'that vote button isn’t recognized.', 'error', undefined, e)],
    flags: MessageFlags.Ephemeral,
  });
}
