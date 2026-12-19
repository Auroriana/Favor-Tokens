import { describe, it, expect } from 'vitest';
import { buildCustomId, parseCustomId } from '../src/discord/custom-ids.js';
import { buildFavorCommand } from '../src/discord/command-definitions.js';
import { buildTradeEmbed, buildVoteButtons, buildVoteEmbed } from '../src/discord/embeds.js';
import { loadPerks, ECONOMY } from '../src/config.js';
import { TradeRow } from '../src/services/trades.js';
import { VoteRow } from '../src/services/votes.js';

describe('Discord custom IDs, commands, and privacy-preserving embeds', () => {
  it('builds and parses persistent custom IDs cleanly', () => {
    expect(parseCustomId(buildCustomId('trade_accept', 42))).toEqual({
      prefix: 'favor',
      action: 'trade_accept',
      id: '42',
    });
    expect(parseCustomId(buildCustomId('vote_cast', 7, 'completed'))).toEqual({
      prefix: 'favor',
      action: 'vote_cast',
      id: '7',
      extra: 'completed',
    });
    expect(parseCustomId('unrelated:foo:bar')).toBeNull();
  });

  it('builds /favor slash command with all perks from perks.json', () => {
    const perks = loadPerks();
    const cmd = buildFavorCommand(perks).toJSON();
    expect(cmd.name).toBe('favor');
    const subNames = (cmd.options ?? []).map((o) => o.name);
    expect(subNames).toEqual(
      expect.arrayContaining([
        'request',
        'bounty',
        'wager',
        'perk',
        'bonus',
        'inbox',
        'balance',
        'leaderboard',
        'setup',
        'season-reset',
        'admin-audit',
      ]),
    );
  });

  it('never leaks private favor text or parties in public dispute vote embeds, and includes View Evidence button', () => {
    const secretText = 'SUPER_SECRET_PRIVATE_TASK_XYZ';
    const trade: TradeRow = {
      id: 99,
      season_id: 1,
      kind: 'favor',
      is_private: 1,
      requestor_id: 'alice',
      acceptor_id: 'bob',
      amount: 3,
      description: secretText,
      status: 'disputed',
      requestor_confirmed_start: 1,
      acceptor_confirmed_start: 1,
      channel_id: 'chan1',
      message_id: null,
      dm_message_id: null,
      created_at: 1000,
      accepted_at: 2000,
      started_at: 3000,
      action_at: 4000,
      expires_at: null,
      resolved_at: null,
    };
    const vote: VoteRow = {
      id: 5,
      season_id: 1,
      vote_type: 'trade_dispute',
      ref_id: 99,
      proposer_id: 'alice',
      beneficiary_id: null,
      reason: null,
      excluded_user_ids: JSON.stringify(['alice', 'bob']),
      status: 'open',
      outcome: null,
      channel_id: 'chan1',
      message_id: null,
      created_at: 4000,
      expires_at: 4000 + ECONOMY.VOTE_EXPIRY_MS,
      resolved_at: null,
    };

    const embedJson = JSON.stringify(buildVoteEmbed(vote, {}, 0, { trade }).toJSON());
    expect(embedJson).not.toContain(secretText);
    expect(embedJson).not.toContain('<@alice>');
    expect(embedJson).not.toContain('<@bob>');

    const rows = buildVoteButtons(vote, true);
    const customIds = rows[0]!.components.map((b) => (b.toJSON() as { custom_id?: string }).custom_id);
    expect(customIds).toContain('favor:vote_evidence:5');

    // Trade embed includes private dispute warning footer when requested
    const tradeEmbed = buildTradeEmbed(trade, true).toJSON();
    expect(tradeEmbed.footer?.text).toContain('disputed');
  });
});
