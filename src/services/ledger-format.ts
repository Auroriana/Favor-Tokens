import { TradeRow } from './trades.js';
import { WagerRow } from './wagers.js';
import { VoteRow } from './votes.js';
import { DEFAULT_EMOJIS, EmojiPalette } from '../discord/emojis.js';

/**
 * Pure ledger message formatter.
 * STRICT PRIVACY GUARANTEE: for private trades (is_private === 1),
 * NEVER include requestor_id, acceptor_id, description, or extra penalty text with mentions.
 */
export function formatTradeLedgerMessage(
  trade: TradeRow,
  extra?: string,
  e: EmojiPalette = DEFAULT_EMOJIS,
): string | null {
  if (trade.is_private === 1) {
    if (
      trade.status === 'completed' ||
      trade.status === 'auto_completed' ||
      trade.status === 'resolved_completed'
    ) {
      return `Private Favor Completed - ${trade.amount} tokens`;
    }
    if (trade.status === 'cancelled_after_start') {
      return `Private Favor Paid (Cancelled After Start) - ${trade.amount} tokens`;
    }
    if (trade.status === 'flaked' || trade.status === 'resolved_flaked') {
      return `Private Favor Flaked - ${trade.amount} tokens refunded`;
    }
    if (trade.status === 'void') {
      return `Private Favor Voided - ${trade.amount} tokens refunded`;
    }
    return null;
  }

  const label = trade.kind === 'bounty' ? 'Bounty' : 'Favor';
  const icon = trade.kind === 'bounty' ? e.whale : e.star;
  if (
    trade.status === 'completed' ||
    trade.status === 'auto_completed' ||
    trade.status === 'resolved_completed'
  ) {
    const how =
      trade.status === 'auto_completed'
        ? 'Auto-Completed'
        : trade.status === 'resolved_completed'
          ? 'Resolved · Completed'
          : 'Completed';
    return `${icon} **${label} #${trade.id} ${how}** · <@${trade.requestor_id}> → <@${trade.acceptor_id}> · **${trade.amount}** token${trade.amount === 1 ? '' : 's'} — _${trade.description}_`;
  }
  if (trade.status === 'cancelled_after_start') {
    return `${icon} **${label} #${trade.id} Paid (Cancelled After Start)** · <@${trade.requestor_id}> → <@${trade.acceptor_id}> · **${trade.amount}** token${trade.amount === 1 ? '' : 's'} — _${trade.description}_`;
  }
  if (trade.status === 'flaked' || trade.status === 'resolved_flaked') {
    const how = trade.status === 'resolved_flaked' ? 'Resolved · Flaked' : 'Flaked';
    return `${e.wing} **${label} #${trade.id} ${how}** · <@${trade.acceptor_id}> flaked on <@${trade.requestor_id}> (${trade.amount} returned)${extra ? ` · ${extra}` : ''} — _${trade.description}_`;
  }
  if (trade.status === 'void') {
    return `${e.butterfly} **${label} #${trade.id} Voided** · <@${trade.requestor_id}> & <@${trade.acceptor_id ?? 'unclaimed'}> (${trade.amount} returned) — _${trade.description}_`;
  }
  return null;
}

export function formatWagerLedgerMessage(
  wager: WagerRow,
  e: EmojiPalette = DEFAULT_EMOJIS,
): string | null {
  if (
    (wager.status === 'completed' ||
      wager.status === 'auto_completed' ||
      wager.status === 'resolved_completed') &&
    wager.winner_id
  ) {
    const loserId = wager.winner_id === wager.creator_id ? wager.opponent_id : wager.creator_id;
    const how =
      wager.status === 'auto_completed'
        ? 'Auto-Confirmed'
        : wager.status === 'resolved_completed'
          ? 'Resolved · Vote'
          : 'Settled';
    return `${e.wing} **Wager #${wager.id} ${how}** · <@${wager.winner_id}> beat <@${loserId}> · **${wager.amount * 2}** token pot (+${wager.amount}) — _${wager.description}_`;
  }
  if (wager.status === 'void') {
    return `${e.butterfly} **Wager #${wager.id} Voided** · <@${wager.creator_id}> vs <@${wager.opponent_id}> (stakes returned) — _${wager.description}_`;
  }
  return null;
}

export function formatPerkLedgerMessage(
  params: {
    userId: string;
    perkName: string;
    cost: number;
    targetUserId?: string;
    detail?: string;
  },
  e: EmojiPalette = DEFAULT_EMOJIS,
): string {
  const target = params.targetUserId ? ` on <@${params.targetUserId}>` : '';
  const detail = params.detail ? ` · ${params.detail}` : '';
  return `${e.bow} **Perk Burned** · <@${params.userId}> spent **${params.cost}** token${params.cost === 1 ? '' : 's'} on \`${params.perkName}\`${target}${detail}`;
}

export function formatBonusLedgerMessage(
  vote: VoteRow,
  bonusAmount: number,
  e: EmojiPalette = DEFAULT_EMOJIS,
): string | null {
  if (vote.status === 'passed' && vote.beneficiary_id) {
    return `${e.heart} **Group Bonus #${vote.id}** · <@${vote.beneficiary_id}> got **+${bonusAmount}** token *(nominated by <@${vote.proposer_id}>)* — _${vote.reason ?? ''}_`;
  }
  if (vote.status === 'skipped_cap' && vote.beneficiary_id) {
    return `${e.butterfly} **Group Bonus #${vote.id} Skipped** · passed for <@${vote.beneficiary_id}>, skipped due to \`${vote.outcome ?? 'cap'}\`.`;
  }
  return null;
}
