import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import { ECONOMY, EconomyConfig, PerkDefinition } from '../config.js';
import { formatDiscordTimestamp } from '../time.js';
import { TradeRow } from '../services/trades.js';
import { WagerRow } from '../services/wagers.js';
import { VoteRow } from '../services/votes.js';
import { getAvailableBalance, isLockedOut, UserRow } from '../services/economy.js';
import { buildCustomId } from './custom-ids.js';
import { DEFAULT_EMOJIS, EmojiPalette } from './emojis.js';
import { THEME, tokensText } from './theme.js';

export type HelpTab = 'basics' | 'deals' | 'perks' | 'rules';

function tradeColor(status: TradeRow['status']): number {
  switch (status) {
    case 'pending':
      return THEME.ICE;
    case 'accepted':
      return THEME.SKY;
    case 'started':
    case 'completion_pending':
      return THEME.AZURE;
    case 'completed':
    case 'auto_completed':
    case 'resolved_completed':
    case 'cancelled_after_start':
      return THEME.SAPPHIRE;
    case 'disputed':
      return THEME.INDIGO;
    case 'flake_pending':
    case 'flaked':
    case 'resolved_flaked':
      return THEME.ALERT;
    default:
      return THEME.SLATE;
  }
}

export function formatTradeStatus(trade: TradeRow): string {
  switch (trade.status) {
    case 'pending':
      return trade.kind === 'bounty' ? 'open bounty' : 'waiting for reply';
    case 'accepted':
      return 'accepted · confirm start';
    case 'started':
      return 'in progress';
    case 'completion_pending':
      return 'marked done · awaiting confirm';
    case 'flake_pending':
      return 'flake claimed · awaiting reply';
    case 'disputed':
      return 'disputed · vote open';
    case 'completed':
      return 'completed';
    case 'auto_completed':
      return 'auto-completed';
    case 'resolved_completed':
      return 'resolved · completed';
    case 'flaked':
      return 'flaked';
    case 'resolved_flaked':
      return 'resolved · flaked';
    case 'declined':
      return 'declined';
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'cancelled';
    case 'cancelled_prestart':
      return 'cancelled before start';
    case 'expired_nostart':
      return 'expired · never started';
    case 'cancelled_after_start':
      return 'cancelled after start · paid';
    case 'void':
      return 'void · refunded';
  }
}

export function buildTradeEmbed(
  trade: TradeRow,
  includePrivateWarning = false,
  e: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const icon = trade.kind === 'bounty' ? e.whale : trade.is_private ? e.butterfly : e.star;
  const kindLabel =
    trade.kind === 'bounty'
      ? `bounty #${trade.id}`
      : trade.is_private
        ? `private favor #${trade.id}`
        : `favor #${trade.id}`;

  const targetText = trade.acceptor_id ? `<@${trade.acceptor_id}>` : '_anyone can claim_';
  const lines: string[] = [
    `<@${trade.requestor_id}> → ${targetText}  ·  **${tokensText(trade.amount)}**`,
    `> ${trade.description}`,
    '',
    `╰ ${e.star} **status:** \`${formatTradeStatus(trade)}\``,
  ];

  if (trade.status === 'accepted') {
    const reqMark = trade.requestor_confirmed_start ? '✓ ready' : '○ waiting';
    const accMark = trade.acceptor_confirmed_start ? '✓ ready' : '○ waiting';
    lines.push(`╰ ${e.star} **start check:** requestor \`${reqMark}\` · helper \`${accMark}\``);
  }

  if (trade.expires_at) {
    lines.push(`╰ ${e.wing} **timer:** ${formatDiscordTimestamp(trade.expires_at, 'R')}`);
  }

  const embed = new EmbedBuilder()
    .setColor(tradeColor(trade.status))
    .setTitle(`${icon} ${kindLabel} · ${tokensText(trade.amount)}`)
    .setDescription(lines.join('\n'));

  if (includePrivateWarning && trade.is_private === 1) {
    embed.setFooter({
      text: 'private · hidden from #favor-ledger, but if disputed, details are shown privately to eligible voters',
    });
  }

  return embed;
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
            .setStyle(ButtonStyle.Primary),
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
            .setStyle(ButtonStyle.Primary),
          new ButtonBuilder()
            .setCustomId(buildCustomId('trade_decline', trade.id))
            .setLabel('Decline')
            .setStyle(ButtonStyle.Secondary),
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
          .setLabel('Mark Complete')
          .setStyle(ButtonStyle.Primary),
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
          .setLabel('Cancel (Pays Helper)')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else if (trade.status === 'completion_pending') {
    if (isReq) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('trade_confirm', trade.id))
          .setLabel('Confirm Done')
          .setStyle(ButtonStyle.Primary),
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
          .setLabel('Contest (Vote)')
          .setStyle(ButtonStyle.Primary),
      );
    }
  }

  if (buttons.length === 0) return [];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))];
}

function wagerColor(status: WagerRow['status']): number {
  switch (status) {
    case 'posted':
      return THEME.ICE;
    case 'active':
    case 'winner_reported':
      return THEME.AZURE;
    case 'disputed':
      return THEME.INDIGO;
    case 'completed':
    case 'auto_completed':
    case 'resolved_completed':
      return THEME.SAPPHIRE;
    default:
      return THEME.SLATE;
  }
}

export function buildWagerEmbed(
  wager: WagerRow,
  e: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const statusLabel = wager.status.replace(/_/g, ' ');
  const lines: string[] = [
    `<@${wager.creator_id}> vs <@${wager.opponent_id}>  ·  **${tokensText(wager.amount)}** each *(pot: ${wager.amount * 2})*`,
    `> ${wager.description}`,
    '',
    `╰ ${e.star} **status:** \`${statusLabel}\``,
  ];

  if (wager.reported_winner_id && wager.status === 'winner_reported') {
    lines.push(
      `╰ ${e.wing} **reported winner:** <@${wager.reported_winner_id}> *(by <@${wager.reported_by_id}>)*`,
    );
  }
  if (wager.winner_id) {
    lines.push(`╰ ${e.heart} **winner:** <@${wager.winner_id}>`);
  }
  if (wager.expires_at) {
    lines.push(`╰ ${e.wing} **timer:** ${formatDiscordTimestamp(wager.expires_at, 'R')}`);
  }

  return new EmbedBuilder()
    .setColor(wagerColor(wager.status))
    .setTitle(`${e.wing} wager #${wager.id} · ${wager.amount * 2} token pot`)
    .setDescription(lines.join('\n'));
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
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_decline', wager.id))
          .setLabel('Decline')
          .setStyle(ButtonStyle.Secondary),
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
          .setLabel('Creator Won')
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_win_opponent', wager.id))
          .setLabel('Opponent Won')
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
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(buildCustomId('wager_contest', wager.id))
          .setLabel('Contest (Vote)')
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
  e: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const isOpen = vote.status === 'open';
  const color = isOpen
    ? vote.vote_type === 'bonus'
      ? THEME.AZURE
      : THEME.INDIGO
    : vote.status === 'passed'
      ? THEME.SAPPHIRE
      : THEME.SLATE;

  const embed = new EmbedBuilder().setColor(color);
  const statusTag = isOpen ? 'open' : `${vote.status}${vote.outcome ? ` · ${vote.outcome}` : ''}`;

  if (vote.vote_type === 'bonus') {
    const lines = [
      `<@${vote.proposer_id}> nominated <@${vote.beneficiary_id}> for **+${cfg.BONUS_AMOUNT} token**`,
      `> ${vote.reason ?? '-'}`,
      '',
      `╰ ${e.star} **votes:** yes **${counts['yes'] ?? 0}** · no **${counts['no'] ?? 0}** *(need ${cfg.VOTE_QUORUM}+ total)*`,
      `╰ ${e.star} **status:** \`${statusTag}\``,
    ];
    if (isOpen) lines.push(`╰ ${e.wing} **closes:** ${formatDiscordTimestamp(vote.expires_at, 'R')}`);
    embed.setTitle(`${e.heart} group bonus vote #${vote.id}`).setDescription(lines.join('\n'));
  } else if (vote.vote_type === 'trade_dispute') {
    const isPrivate = context.trade?.is_private === 1;
    const lines: string[] = [];
    if (isPrivate) {
      lines.push(
        `this dispute is for a **private favor**.`,
        `╰ eligible voters can tap **View Evidence** below to inspect it privately.`,
      );
    } else if (context.trade) {
      lines.push(
        `<@${context.trade.requestor_id}> → <@${context.trade.acceptor_id}>  ·  **${tokensText(context.trade.amount)}**`,
        `> ${context.trade.description}`,
      );
    }
    lines.push(
      '',
      `╰ ${e.star} **votes:** completed **${counts['completed'] ?? 0}** · flaked **${counts['flaked'] ?? 0}** · void **${counts['void'] ?? 0}** *(need ${cfg.VOTE_QUORUM}+)*`,
      `╰ ${e.star} **status:** \`${statusTag}\``,
    );
    if (isOpen) lines.push(`╰ ${e.wing} **closes:** ${formatDiscordTimestamp(vote.expires_at, 'R')}`);
    embed
      .setTitle(`${e.wing} dispute vote #${vote.id} · ${isPrivate ? 'private favor' : `trade #${vote.ref_id}`}`)
      .setDescription(lines.join('\n'));
  } else {
    const lines: string[] = [];
    if (context.wager) {
      lines.push(
        `<@${context.wager.creator_id}> vs <@${context.wager.opponent_id}>  ·  **${context.wager.amount * 2} token pot**`,
        `> ${context.wager.description}`,
      );
    }
    lines.push(
      '',
      `╰ ${e.star} **votes:** creator **${counts['creator_wins'] ?? 0}** · opponent **${counts['opponent_wins'] ?? 0}** · void **${counts['void'] ?? 0}** *(need ${cfg.VOTE_QUORUM}+)*`,
      `╰ ${e.star} **status:** \`${statusTag}\``,
    );
    if (isOpen) lines.push(`╰ ${e.wing} **closes:** ${formatDiscordTimestamp(vote.expires_at, 'R')}`);
    embed
      .setTitle(`${e.wing} wager dispute #${vote.id} · wager #${vote.ref_id}`)
      .setDescription(lines.join('\n'));
  }

  if (isOpen) {
    embed.setFooter({
      text: `involved members can't vote · you can change your vote until close (${total} cast)`,
    });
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
        .setLabel('Yes (+1)')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'no'))
        .setLabel('No')
        .setStyle(ButtonStyle.Secondary),
    );
  } else if (vote.vote_type === 'trade_dispute') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'completed'))
        .setLabel('Completed (Pay)')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'flaked'))
        .setLabel('Flaked (Penalty)')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'void'))
        .setLabel('Void (Refund)')
        .setStyle(ButtonStyle.Secondary),
    );
    if (isPrivateTrade) {
      buttons.push(
        new ButtonBuilder()
          .setCustomId(buildCustomId('vote_evidence', vote.id))
          .setLabel('View Evidence')
          .setStyle(ButtonStyle.Secondary),
      );
    }
  } else {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'creator_wins'))
        .setLabel('Creator Won')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'opponent_wins'))
        .setLabel('Opponent Won')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(buildCustomId('vote_cast', vote.id, 'void'))
        .setLabel('Void (Refund)')
        .setStyle(ButtonStyle.Secondary),
    );
  }

  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)];
}

/**
 * Simplified, plain-English wallet card (no "escrow" jargon).
 */
export function buildBalanceEmbed(
  user: UserRow,
  monthlyBonusCount: number,
  now: number,
  cfg: EconomyConfig = ECONOMY,
  avatarUrl?: string,
  e: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const available = getAvailableBalance(user);
  const maxSpendWithDebt = Math.max(0, available - cfg.DEBT_FLOOR);
  const lockedOut = isLockedOut(user, now);

  const bonusText =
    cfg.BONUS_MONTHLY_CAP === null
      ? `${monthlyBonusCount} this month`
      : `${monthlyBonusCount}/${cfg.BONUS_MONTHLY_CAP} this month`;

  const dmText =
    user.dm_status === 'enabled'
      ? 'on'
      : user.dm_status === 'disabled'
        ? 'off (use /favor inbox)'
        : 'not tested';

  const nickText = user.nickname_opt_out ? 'opted out' : 'allowed';

  const holdLine =
    user.locked > 0
      ? `╰ **${available}** ready to spend  ·  **${user.locked}** on hold *(in open deals)*`
      : `╰ **${available}** ready to spend  ·  **0** on hold`;

  const lines = [
    `${e.star} **${tokensText(user.balance)}** in your wallet`,
    holdLine,
    `╰ can spend up to **${maxSpendWithDebt}** *(balance can dip to **${cfg.DEBT_FLOOR}**)*`,
    '',
    `01 · ${e.heart} **dms:** \`${dmText}\`  ·  **bonuses:** \`${bonusText}\``,
    `02 · ${e.bow} **nickname perk:** \`${nickText}\`  ·  **lockout:** ${
      lockedOut && user.locked_out_until
        ? `until ${formatDiscordTimestamp(user.locked_out_until, 'R')}`
        : '`none`'
    }`,
  ];

  const embed = new EmbedBuilder()
    .setColor(lockedOut ? THEME.ALERT : THEME.SKY)
    .setTitle(`↳ ˚ your wallet ${e.teddy}`)
    .setDescription(lines.join('\n'))
    .setFooter({
      text: `group bonuses pause at ${cfg.SOFT_CAP}+ tokens · run /favor setup to update settings`,
    });

  if (avatarUrl) {
    embed.setThumbnail(avatarUrl);
  }

  return embed;
}

export function buildHelpEmbed(
  tab: HelpTab,
  perks: PerkDefinition[],
  cfg: EconomyConfig = ECONOMY,
  botAvatarUrl?: string,
  e: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(THEME.SKY);
  if (botAvatarUrl) {
    embed.setThumbnail(botAvatarUrl);
  }

  if (tab === 'basics') {
    embed
      .setTitle(`↳ ˚ favor tokens guide ${e.butterfly}`)
      .setDescription(
        [
          `everyone starts with **${tokensText(cfg.JOIN_GRANT)}** ${e.heart}`,
          `trade them for favors, open bounties, 1v1 bets, or fun server perks.`,
          '',
          `**01 · essentials** ${e.teddy}`,
          '╰ `/favor setup` — test your DMs & toggle nickname perk opt-out',
          '╰ `/favor balance` — check your wallet & spendable tokens',
          '╰ `/favor inbox` — see and click buttons on all your open deals',
          '',
          `**02 · favors, bounties & bets** ${e.whale}`,
          '╰ `/favor request` — ask a friend for a favor *(public or private)*',
          '╰ `/favor bounty` — post an open task; first person to claim takes it',
          '╰ `/favor wager` — challenge a friend to a 1v1 token bet',
          '',
          `**03 · perks, bonuses & ranks** ${e.bow}`,
          '╰ `/favor perk` — spend tokens on server perks',
          '╰ `/favor bonus` — nominate a friend for a +1 group bonus vote',
          '╰ `/favor leaderboard` — check this season’s top helpers & spenders',
        ].join('\n'),
      )
      .setFooter({ text: 'tap the tabs below to learn how deals, perks, and rules work' });
    return embed;
  }

  if (tab === 'deals') {
    embed
      .setTitle(`↳ ˚ how deals & holds work ${e.whale}`)
      .setDescription(
        [
          `**01 · what does "on hold" mean?** ${e.star}`,
          '╰ when you request a favor, post a bounty, or start a wager, your tokens are set aside so you can’t double-spend them.',
          '╰ if it’s declined, cancelled before starting, or expires, they go right back to your wallet.',
          '',
          `**02 · favors & bounties flow** ${e.heart}`,
          '╰ **1.** requestor posts it → helper accepts *(or claims bounty)*',
          '╰ **2.** **both** people press **Confirm Start** *(within 72h)*',
          '╰ **3.** helper finishes & presses **Mark Complete**',
          '╰ **4.** requestor has **48h** to Confirm or Dispute *(no reply = auto-paid!)*',
          '',
          `**03 · 1v1 wagers** ${e.wing}`,
          '╰ creator puts up their stake → opponent accepts and matches it',
          '╰ either side reports the winner → the other has **48h** to Confirm or Contest',
          '╰ winner takes the full pot!',
          '',
          `**04 · flaking & disputes** ${e.butterfly}`,
          `╰ if a helper bails after starting, requestor can **Claim Flake** *(24h to accept or contest)*`,
          '╰ contested deals go to a **48h group vote** *(involved people can’t vote; ties = full refund)*',
        ].join('\n'),
      )
      .setFooter({ text: 'you always get a reminder before any auto-confirm fires' });
    return embed;
  }

  if (tab === 'perks') {
    const perkLines = perks.map((p) => {
      const cd = p.cooldown ? `${p.cooldown.maxUses}/${p.cooldown.period}` : 'no cooldown';
      const targetNote = p.requiresTarget ? ' · needs target' : '';
      return `╰ \`${p.name}\` — **${tokensText(p.cost)}** *(${cd}${targetNote})*\n　 ${p.description}`;
    });

    embed
      .setTitle(`↳ ˚ perks & group bonuses ${e.bow}`)
      .setDescription(
        [
          `**01 · available perks** *(tokens spent here are burned!)* ${e.star}`,
          ...(perkLines.length > 0 ? perkLines : ['╰ _no perks configured_']),
          '',
          `**02 · nickname perk safety** ${e.teddy}`,
          '╰ you can opt out anytime in `/favor setup`',
          '╰ nicknames auto-revert after **7 days**',
          '',
          `**03 · group bonuses (+1 token)** ${e.heart}`,
          '╰ use `/favor bonus` to nominate someone who did something awesome for the group',
          `╰ passes on a 48h majority vote *(needs at least **${cfg.VOTE_QUORUM}** votes)*`,
          `╰ pauses if they already have **${cfg.SOFT_CAP}+** tokens` +
            (cfg.BONUS_MONTHLY_CAP !== null ? ` or hit **${cfg.BONUS_MONTHLY_CAP}/month**` : ''),
        ].join('\n'),
      )
      .setFooter({ text: 'perk burns count toward the Top Spender seasonal title' });
    return embed;
  }

  embed
    .setTitle(`↳ ˚ rules & limits ${e.planet}`)
    .setDescription(
      [
        `**01 · wallet limits** ${e.star}`,
        `╰ starting wallet: **${tokensText(cfg.JOIN_GRANT)}** · zero fees, 1-for-1 trades`,
        `╰ debt limit: you can dip down to **${cfg.DEBT_FLOOR}** for favors/wagers *(perks need non-negative tokens)*`,
        `╰ open limit: max **${cfg.MAX_OPEN_REQUESTS}** pending requests/bounties at once`,
        '',
        `**02 · flake penalty** ${e.wing}`,
        `╰ flaking pays **${tokensText(cfg.FLAKE_FINE)}** to the requestor`,
        `╰ if you can’t afford it above **${cfg.DEBT_FLOOR}**, you get a **${cfg.FLAKE_LOCKOUT_DAYS}-day lockout** from accepting deals instead`,
        '',
        `**03 · privacy** ${e.butterfly}`,
        '╰ private favors DM the target and show only `"Private Favor Completed - X tokens"` in `#favor-ledger`',
        '╰ if a private favor is disputed, eligible voters can click **View Evidence** privately',
        '',
        `**04 · seasons & titles** ${e.planet}`,
        '╰ **Top Helper:** 1 counted favor per pair each week *(prevents ping-pong farming)*',
        '╰ **Top Spender:** most tokens burned on perks *(hoarding never counts)*',
        `╰ season resets snapshot winners and reset everyone to **${tokensText(cfg.JOIN_GRANT)}**`,
      ].join('\n'),
    )
    .setFooter({ text: 'weekly & monthly resets follow Asia/Manila time' });
  return embed;
}

export function buildHelpButtons(activeTab: HelpTab): ActionRowBuilder<ButtonBuilder>[] {
  const tabs: Array<{ id: HelpTab; label: string }> = [
    { id: 'basics', label: 'Overview' },
    { id: 'deals', label: 'How Deals Work' },
    { id: 'perks', label: 'Perks & Bonuses' },
    { id: 'rules', label: 'Rules & Limits' },
  ];

  const buttons = tabs.map((t) =>
    new ButtonBuilder()
      .setCustomId(buildCustomId('help', t.id))
      .setLabel(t.label)
      .setStyle(t.id === activeTab ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(t.id === activeTab),
  );

  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)];
}
