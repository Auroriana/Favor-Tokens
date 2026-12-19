import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import { ECONOMY, EconomyConfig } from '../config.js';
import { formatDiscordTimestamp } from '../time.js';
import { TradeRow } from '../services/trades.js';
import { WagerRow } from '../services/wagers.js';
import { VoteRow } from '../services/votes.js';
import { getAvailableBalance, isLockedOut, UserRow } from '../services/economy.js';
import { buildCustomId } from './custom-ids.js';

export function buildTradeEmbed(trade: TradeRow, includePrivateWarning = false): EmbedBuilder {
  const titlePrefix =
    trade.kind === 'bounty'
      ? `Bounty #${trade.id}`
      : trade.is_private
        ? `Private Favor #${trade.id}`
        : `Favor #${trade.id}`;

  const colorMap: Record<string, number> = {
    pending: 0xf1c40f,
    accepted: 0x3498db,
    started: 0x9b59b6,
    completion_pending: 0x1abc9c,
    flake_pending: 0xe67e22,
    disputed: 0xe74c3c,
    completed: 0x2ecc71,
    auto_completed: 0x2ecc71,
    resolved_completed: 0x2ecc71,
    cancelled_after_start: 0x2ecc71,
    flaked: 0xc0392b,
    resolved_flaked: 0xc0392b,
    declined: 0x95a5a6,
    expired: 0x95a5a6,
    cancelled: 0x95a5a6,
    cancelled_prestart: 0x95a5a6,
    expired_nostart: 0x95a5a6,
    void: 0x95a5a6,
  };

  const embed = new EmbedBuilder()
    .setTitle(`${titlePrefix} — ${trade.amount} token(s)`)
    .setColor(colorMap[trade.status] ?? 0x95a5a6)
    .addFields(
      { name: 'Requestor', value: `<@${trade.requestor_id}>`, inline: true },
      {
        name: trade.kind === 'bounty' ? 'Claimer' : 'Target',
        value: trade.acceptor_id ? `<@${trade.acceptor_id}>` : '_Unclaimed_',
        inline: true,
      },
      { name: 'Status', value: formatTradeStatus(trade), inline: true },
      { name: 'Task', value: trade.description },
    );

  if (trade.status === 'accepted') {
    const reqCheck = trade.requestor_confirmed_start ? 'Confirmed' : 'Waiting';
    const accCheck = trade.acceptor_confirmed_start ? 'Confirmed' : 'Waiting';
    embed.addFields({
      name: 'Start Confirmation',
      value: `Requestor: **${reqCheck}** | Acceptor: **${accCheck}**`,
    });
  }

  if (trade.expires_at) {
    embed.addFields({
      name: 'Next Auto-Action / Deadline',
      value: formatDiscordTimestamp(trade.expires_at, 'R'),
      inline: true,
    });
  }

  if (includePrivateWarning && trade.is_private === 1) {
    embed.setFooter({
      text: 'Private favor: hidden from public ledger, but if disputed, details are revealed to eligible voters via View Evidence.',
    });
  }

  return embed;
}

export function formatTradeStatus(trade: TradeRow): string {
  switch (trade.status) {
    case 'pending':
      return trade.kind === 'bounty' ? 'Open Bounty' : 'Pending Acceptance';
    case 'accepted':
      return 'Accepted (Awaiting Start Confirmation)';
    case 'started':
      return 'Started (In Progress)';
    case 'completion_pending':
      return 'Completion Reported (Awaiting Confirmation)';
    case 'flake_pending':
      return 'Flake Claimed (Awaiting Response)';
    case 'disputed':
      return 'Disputed (Group Vote Open)';
    case 'completed':
      return 'Completed';
    case 'auto_completed':
      return 'Auto-Completed';
    case 'resolved_completed':
      return 'Resolved: Completed';
    case 'flaked':
      return 'Flaked';
    case 'resolved_flaked':
      return 'Resolved: Flaked';
    case 'declined':
      return 'Declined';
    case 'expired':
      return 'Expired';
    case 'cancelled':
      return 'Cancelled';
    case 'cancelled_prestart':
      return 'Cancelled (Pre-Start)';
    case 'expired_nostart':
      return 'Expired (Never Started)';
    case 'cancelled_after_start':
      return 'Cancelled After Start (Paid)';
    case 'void':
      return 'Void (Refunded)';
  }
}

export function buildTradeButtons(
  trade: TradeRow,
  viewerId?: string,
): ActionRowBuilder<ButtonBuilder>[] {
  const buttons: ButtonBuilder[] = [];
  const isReq = !viewerId || viewerId === trade.requestor_id;
  const isAcc = !viewerId || viewerId === trade.acceptor_id;

  if (trade.status === 'pending') {
    if (trade.kind === 'bounty') {
      if (!viewerId || viewerId !== trade.requestor_id) {
        buttons.push(
          new ButtonBuilder()
            .setCustomId(buildCustomId('trade_claim', trade.id))
            .setLabel('Claim Bounty')
            .setStyle(ButtonStyle.Success),
        );
      }
      if (isReq) {
        buttons.push(
          new ButtonBuilder()
            .setCustomId(buildCustomId('trade_cancel', trade.id))
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
        );
      }
    } else {
      if (isAcc) {
        buttons.push(
          new ButtonBuilder()
            .setCustomId(buildCustomId('trade_accept', trade.id))
            .setLabel('Accept')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(buildCustomId('trade_decline', trade.id))
            .setLabel('Decline')
            .setStyle(ButtonStyle.Danger),
        );
      }
      if (isReq) {
        buttons.push(
          new ButtonBuilder()
            .setCustomId(buildCustomId('trade_cancel', trade.id))
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
        );
      }
    }
  } else if (trade.status === 'accepted') {
    const canConfirm =
      !viewerId ||
      (viewerId === trade.requestor_id && trade.requestor_confirmed_start === 0) ||
      (viewerId === trade.acceptor_id && trade.acceptor_confirmed_start === 0);
    if (canConfirm) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_start', trade.id))
          .setLabel('Confirm Start')
          .setStyle(ButtonStyle.Primary),
      );
    }
    if (isReq || isAcc) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_cancel_prestart', trade.id))
          .setLabel('Cancel Pre-Start')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (trade.status === 'started') {
    if (isAcc) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_complete', trade.id))
          .setLabel('Complete')
          .setStyle(ButtonStyle.Success),
      );
    }
    if (isReq) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_flake', trade.id))
          .setLabel('Claim Flake')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_cancel_after', trade.id))
          .setLabel('Cancel (Pays Acceptor)')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (trade.status === 'completion_pending') {
    if (isReq) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_confirm', trade.id))
          .setLabel('Confirm Complete')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_dispute', trade.id))
          .setLabel('Dispute')
          .setStyle(ButtonStyle.Danger),
      );
    }
  } else if (trade.status === 'flake_pending') {
    if (isAcc) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_flake_accept', trade.id))
          .setLabel('Accept Flake')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_flake_contest', trade.id))
          .setLabel('Contest Flake')
          .setStyle(ButtonStyle.Primary),
      );
    }
  }

  if (buttons.length === 0) return [];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))];
}

export function buildWagerEmbed(wager: WagerRow): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle(`Wager #${wager.id} — ${wager.amount} token(s) each (pot: ${wager.amount * 2})`)
    .setColor(wager.status === 'active' ? 0x9b59b6 : wager.status === 'posted' ? 0xf1c40f : 0x2ecc71)
    .addFields(
      { name: 'Creator', value: `<@${wager.creator_id}>`, inline: true },
      { name: 'Opponent', value: `<@${wager.opponent_id}>`, inline: true },
      { name: 'Status', value: wager.status.replace(/_/g, ' '), inline: true },
      { name: 'Terms', value: wager.description },
    );

  if (wager.reported_winner_id && wager.status === 'winner_reported') {
    embed.addFields({
      name: 'Reported Winner',
      value: `<@${wager.reported_winner_id}> (reported by <@${wager.reported_by_id}>)`,
    });
  }
  if (wager.winner_id) {
    embed.addFields({ name: 'Winner', value: `<@${wager.winner_id}>` });
  }
  if (wager.expires_at) {
    embed.addFields({
      name: 'Deadline',
      value: formatDiscordTimestamp(wager.expires_at, 'R'),
      inline: true,
    });
  }
  return embed;
}

export function buildWagerButtons(
  wager: WagerRow,
  viewerId?: string,
): ActionRowBuilder<ButtonBuilder>[] {
  const buttons: ButtonBuilder[] = [];
  const isCreator = !viewerId || viewerId === wager.creator_id;
  const isOpp = !viewerId || viewerId === wager.opponent_id;

  if (wager.status === 'posted') {
    if (isOpp) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_accept', wager.id))
          .setLabel('Accept Wager')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_decline', wager.id))
          .setLabel('Decline')
          .setStyle(ButtonStyle.Danger),
      );
    }
    if (isCreator) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_cancel', wager.id))
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (wager.status === 'active') {
    if (isCreator || isOpp) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_win_creator', wager.id))
          .setLabel('Report Creator Won')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_win_opponent', wager.id))
          .setLabel('Report Opponent Won')
          .setStyle(ButtonStyle.Primary),
      );
    }
  } else if (wager.status === 'winner_reported') {
    const canRespond =
      !viewerId ||
      ((viewerId === wager.creator_id || viewerId === wager.opponent_id) &&
        viewerId !== wager.reported_by_id);
    if (canRespond) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_confirm', wager.id))
          .setLabel('Confirm Winner')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_contest', wager.id))
          .setLabel('Contest (Dispute)')
          .setStyle(ButtonStyle.Danger),
      );
    }
  }

  if (buttons.length === 0) return [];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))];
}

export function buildVoteEmbed(
  vote: VoteRow,
  counts: Record<string, number>,
  total: number,
  context: { trade?: TradeRow; wager?: WagerRow } = {},
  cfg: EconomyConfig = ECONOMY,
): EmbedBuilder {
  const isOpen = vote.status === 'open';
  const embed = new EmbedBuilder().setColor(isOpen ? 0x5865f2 : 0x95a5a6);

  if (vote.vote_type === 'bonus') {
    embed
      .setTitle(`Group Bonus Vote #${vote.id} (+${cfg.BONUS_AMOUNT} token)`)
      .addFields(
        { name: 'Proposed By', value: `<@${vote.proposer_id}>`, inline: true },
        { name: 'Beneficiary', value: `<@${vote.beneficiary_id}>`, inline: true },
        { name: 'Status', value: isOpen ? 'Open' : `${vote.status} (${vote.outcome ?? '-'})`, inline: true },
        { name: 'Reason', value: vote.reason ?? '-' },
        {
          name: 'Tally',
          value: `Yes: **${counts['yes'] ?? 0}** | No: **${counts['no'] ?? 0}** (Total: ${total}, Quorum: ${cfg.VOTE_QUORUM})`,
        },
      );
  } else if (vote.vote_type === 'trade_dispute') {
    const isPrivate = context.trade?.is_private === 1;
    embed.setTitle(`Dispute Vote #${vote.id} — ${isPrivate ? 'Private Favor' : `Trade #${vote.ref_id}`}`);
    if (isPrivate) {
      embed.addFields({
        name: 'Details',
        value: 'This dispute is for a **private favor**. Eligible voters can click **View Evidence** below to inspect the task and parties privately.',
      });
    } else if (context.trade) {
      embed.addFields(
        { name: 'Requestor', value: `<@${context.trade.requestor_id}>`, inline: true },
        { name: 'Acceptor', value: `<@${context.trade.acceptor_id}>`, inline: true },
        { name: 'Amount', value: `${context.trade.amount} token(s)`, inline: true },
        { name: 'Task', value: context.trade.description },
      );
    }
    embed.addFields(
      { name: 'Status', value: isOpen ? 'Open' : `${vote.status} (${vote.outcome ?? '-'})`, inline: true },
      {
        name: 'Tally',
        value: `Completed: **${counts['completed'] ?? 0}** | Flaked: **${counts['flaked'] ?? 0}** | Void: **${counts['void'] ?? 0}** (Total: ${total}, Quorum: ${cfg.VOTE_QUORUM})`,
      },
    );
  } else {
    embed.setTitle(`Wager Dispute Vote #${vote.id} — Wager #${vote.ref_id}`);
    if (context.wager) {
      embed.addFields(
        { name: 'Creator', value: `<@${context.wager.creator_id}>`, inline: true },
        { name: 'Opponent', value: `<@${context.wager.opponent_id}>`, inline: true },
        { name: 'Pot', value: `${context.wager.amount * 2} token(s)`, inline: true },
        { name: 'Terms', value: context.wager.description },
      );
    }
    embed.addFields(
      { name: 'Status', value: isOpen ? 'Open' : `${vote.status} (${vote.outcome ?? '-'})`, inline: true },
      {
        name: 'Tally',
        value: `Creator Wins: **${counts['creator_wins'] ?? 0}** | Opponent Wins: **${counts['opponent_wins'] ?? 0}** | Void: **${counts['void'] ?? 0}** (Total: ${total}, Quorum: ${cfg.VOTE_QUORUM})`,
      },
    );
  }

  if (isOpen) {
    embed.addFields({
      name: 'Closes',
      value: formatDiscordTimestamp(vote.expires_at, 'R'),
      inline: true,
    });
    embed.setFooter({ text: 'Eligible voters exclude involved parties. You may change your vote until close.' });
  }

  return embed;
}

export function buildVoteButtons(
  vote: VoteRow,
  isPrivateTrade = false,
): ActionRowBuilder<ButtonBuilder>[] {
  if (vote.status !== 'open') return [];
  const buttons: ButtonBuilder[] = [];

  if (vote.vote_type === 'bonus') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'yes'))
        .setLabel('Vote Yes')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'no'))
        .setLabel('Vote No')
        .setStyle(ButtonStyle.Danger),
    );
  } else if (vote.vote_type === 'trade_dispute') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'completed'))
        .setLabel('Completed (Pay Acceptor)')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'flaked'))
        .setLabel('Flaked (Refund + Penalty)')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'void'))
        .setLabel('Void (Refund Only)')
        .setStyle(ButtonStyle.Secondary),
    );
    if (isPrivateTrade) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('vote_evidence', vote.id))
          .setLabel('View Evidence')
          .setStyle(ButtonStyle.Primary),
      );
    }
  } else {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'creator_wins'))
        .setLabel('Creator Wins')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'opponent_wins'))
        .setLabel('Opponent Wins')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'void'))
        .setLabel('Void (Refund Both)')
        .setStyle(ButtonStyle.Secondary),
    );
  }

  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)];
}

export function buildBalanceEmbed(
  user: UserRow,
  monthlyBonusCount: number,
  now: number,
  cfg: EconomyConfig = ECONOMY,
): EmbedBuilder {
  const available = getAvailableBalance(user);
  const lockedOut = isLockedOut(user, now);
  const capText =
    cfg.BONUS_MONTHLY_CAP === null
      ? `${monthlyBonusCount} (uncapped)`
      : `${monthlyBonusCount} / ${cfg.BONUS_MONTHLY_CAP}`;

  const dmLabel =
    user.dm_status === 'enabled'
      ? 'Enabled'
      : user.dm_status === 'disabled'
        ? 'Disabled (use /favor inbox)'
        : 'Not tested (run /favor setup)';

  return new EmbedBuilder()
    .setTitle('Your Favor Tokens Balance')
    .setColor(lockedOut ? 0xe74c3c : 0x5865f2)
    .addFields(
      { name: 'Balance', value: `**${user.balance}** token(s)`, inline: true },
      { name: 'Locked in Escrow', value: `**${user.locked}** token(s)`, inline: true },
      { name: 'Available', value: `**${available}** (floor: ${cfg.DEBT_FLOOR})`, inline: true },
      { name: 'DM Status', value: dmLabel, inline: true },
      { name: 'Group Bonuses (This Month)', value: capText, inline: true },
      {
        name: 'Lockout Status',
        value:
          lockedOut && user.locked_out_until
            ? `Locked out until ${formatDiscordTimestamp(user.locked_out_until, 'f')} (${formatDiscordTimestamp(user.locked_out_until, 'R')})`
            : 'None',
        inline: true,
      },
      {
        name: 'Nickname Perk Opt-Out',
        value: user.nickname_opt_out ? 'Opted Out' : 'Allowed',
        inline: true,
      },
    )
    .setFooter({
      text: `Soft cap for Group Bonuses: ${cfg.SOFT_CAP} tokens (does not affect favors, bounties, or wagers).`,
    });
}
