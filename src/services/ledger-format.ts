import { TradeRow } from './trades.js';
import { WagerRow } from './wagers.js';
import { VoteRow } from './votes.js';

/**
 * Pure ledger message formatter.
 * STRICT PRIVACY GUARANTEE: for private trades (is_private === 1),
 * NEVER include requestor_id, acceptor_id, description, or extra penalty text with mentions.
 */
export function formatTradeLedgerMessage(trade: TradeRow, extra?: string): string | null {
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
  if (
    trade.status === 'completed' ||
    trade.status === 'auto_completed' ||
    trade.status === 'resolved_completed'
  ) {
    const how =
      trade.status === 'auto_completed'
        ? 'Auto-Completed'
        : trade.status === 'resolved_completed'
          ? 'Resolved Completed (Dispute Vote)'
          : 'Completed';
    return `**${label} #${trade.id} ${how}** — <@${trade.requestor_id}> → <@${trade.acceptor_id}> (**${trade.amount}** token(s)) | _${trade.description}_`;
  }
  if (trade.status === 'cancelled_after_start') {
    return `**${label} #${trade.id} Cancelled After Start** — <@${trade.requestor_id}> paid <@${trade.acceptor_id}> (**${trade.amount}** token(s)) | _${trade.description}_`;
  }
  if (trade.status === 'flaked' || trade.status === 'resolved_flaked') {
    const how = trade.status === 'resolved_flaked' ? 'Resolved Flaked (Dispute Vote)' : 'Flaked';
    return `**${label} #${trade.id} ${how}** — <@${trade.acceptor_id}> flaked on <@${trade.requestor_id}> (${trade.amount} token(s) refunded)${extra ? ` | ${extra}` : ''} | _${trade.description}_`;
  }
  if (trade.status === 'void') {
    return `**${label} #${trade.id} Voided** — <@${trade.requestor_id}> & <@${trade.acceptor_id ?? 'unclaimed'}> (${trade.amount} token(s) refunded, no penalty) | _${trade.description}_`;
  }
  return null;
}

export function formatWagerLedgerMessage(wager: WagerRow): string | null {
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
          ? 'Resolved (Dispute Vote)'
          : 'Settled';
    return `**Wager #${wager.id} ${how}** — <@${wager.winner_id}> beat <@${loserId}> and won **${wager.amount * 2}** token(s) (net +${wager.amount}) | _${wager.description}_`;
  }
  if (wager.status === 'void') {
    return `**Wager #${wager.id} Voided** — <@${wager.creator_id}> vs <@${wager.opponent_id}> (stakes refunded) | _${wager.description}_`;
  }
  return null;
}

export function formatPerkLedgerMessage(params: {
  userId: string;
  perkName: string;
  cost: number;
  targetUserId?: string;
  detail?: string;
}): string {
  const target = params.targetUserId ? ` on <@${params.targetUserId}>` : '';
  const detail = params.detail ? ` (${params.detail})` : '';
  return `**Perk Burned** — <@${params.userId}> burned **${params.cost}** token(s) for \`${params.perkName}\`${target}${detail}`;
}

export function formatBonusLedgerMessage(vote: VoteRow, bonusAmount: number): string | null {
  if (vote.status === 'passed' && vote.beneficiary_id) {
    return `**Group Bonus Minted (Vote #${vote.id})** — <@${vote.beneficiary_id}> received **+${bonusAmount}** token (proposed by <@${vote.proposer_id}>) | _${vote.reason ?? ''}_`;
  }
  if (vote.status === 'skipped_cap' && vote.beneficiary_id) {
    return `**Group Bonus Skipped (Vote #${vote.id})** — Passed vote for <@${vote.beneficiary_id}>, but skipped due to \`${vote.outcome ?? 'cap'}\`.`;
  }
  return null;
}
