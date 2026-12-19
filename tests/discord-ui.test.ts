import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildCustomId, parseCustomId } from '../src/discord/custom-ids.js';
import { buildFavorCommand } from '../src/discord/command-definitions.js';
import {
  buildBalanceEmbed,
  buildHelpButtons,
  buildHelpEmbed,
  buildTradeEmbed,
  buildVoteButtons,
  buildVoteEmbed,
} from '../src/discord/embeds.js';
import { buildLeaderboardEmbed } from '../src/discord/handlers/leaderboard.js';
import { buildEmojiPaletteFromMap } from '../src/discord/emojis.js';
import { THEME } from '../src/discord/theme.js';
import { loadPerks, ECONOMY } from '../src/config.js';
import { TradeRow } from '../src/services/trades.js';
import { VoteRow } from '../src/services/votes.js';
import { UserRow } from '../src/services/economy.js';

describe('Discord custom IDs, commands, blue theme, help, and privacy-preserving embeds', () => {
  it('resolves all 8 custom guild blue emojis and renders them in embeds', () => {
    const map = new Map<string, string>([
      ['starblue', '<:starblue:101>'],
      ['blueheart', '<:blueheart:102>'],
      ['bluebow', '<:bluebow:103>'],
      ['bluebutterfly', '<:bluebutterfly:104>'],
      ['blueplanet', '<:blueplanet:105>'],
      ['blueteddy', '<:blueteddy:106>'],
      ['bluewhale', '<a:bluewhale:107>'],
      ['bluewing', '<:bluewing:108>'],
    ]);
    const palette = buildEmojiPaletteFromMap(map);
    const perks = loadPerks();

    const helpAll = (['basics', 'deals', 'perks', 'rules'] as const)
      .map((t) => JSON.stringify(buildHelpEmbed(t, perks, ECONOMY, undefined, palette).toJSON()))
      .join('\n');

    for (const rendered of map.values()) {
      expect(helpAll).toContain(rendered);
    }

    const lbJson = JSON.stringify(
      buildLeaderboardEmbed(
        { seasonId: 1, stats: [], mostFavorsWinners: [], mostBurnedWinners: [] },
        undefined,
        palette,
      ).toJSON(),
    );
    expect(lbJson).toContain('<:blueplanet:105>');
    expect(lbJson).toContain('<:blueteddy:106>');
    expect(lbJson).toContain('<:bluebow:103>');
    expect(lbJson).toContain('<:blueheart:102>');
  });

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
    expect(parseCustomId(buildCustomId('help', 'deals'))).toEqual({
      prefix: 'favor',
      action: 'help',
      id: 'deals',
    });
    expect(parseCustomId('unrelated:foo:bar')).toBeNull();
  });

  it('builds /favor slash command with help and all perks from perks.json', () => {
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
        'help',
        'season-reset',
        'admin-audit',
      ]),
    );
  });

  it('uses plain-English wallet wording in /favor balance (no Escrow jargon) and blue theme', () => {
    const user: UserRow = {
      user_id: 'u1',
      balance: 5,
      locked: 2,
      dm_status: 'enabled',
      nickname_opt_out: 0,
      locked_out_until: null,
      archived: 0,
      archived_at: null,
      joined_season_id: 1,
      created_at: 1000,
      updated_at: 1000,
    };

    const json = buildBalanceEmbed(user, 1, 2000, ECONOMY).toJSON();
    expect(json.color).toBe(THEME.SKY);
    const fullText = JSON.stringify(json);
    expect(fullText.toLowerCase()).not.toContain('escrow');
    expect(fullText).toContain('on hold');
    expect(fullText).toContain('ready to spend');
    expect(fullText).toContain('1/2 this month');
  });

  it('builds interactive /favor help embeds for all 4 tabs and modern blue leaderboard', () => {
    const perks = loadPerks();
    for (const tab of ['basics', 'deals', 'perks', 'rules'] as const) {
      const embed = buildHelpEmbed(tab, perks, ECONOMY).toJSON();
      expect(embed.color).toBe(THEME.SKY);
      expect(embed.description).toBeTruthy();
      const rows = buildHelpButtons(tab);
      expect(rows[0]!.components).toHaveLength(4);
    }

    const emptyLb = buildLeaderboardEmbed({
      seasonId: 1,
      stats: [],
      mostFavorsWinners: [],
      mostBurnedWinners: [],
    }).toJSON();
    expect(emptyLb.color).toBe(THEME.SKY);
    expect(emptyLb.description).toContain('top helper');
    expect(emptyLb.description).toContain('top spender');
    expect(emptyLb.description).toContain('up for grabs');

    // Verify bundled modern bot avatar exists
    const avatarPath = path.resolve(process.cwd(), 'assets', 'bot-avatar.png');
    expect(fs.existsSync(avatarPath)).toBe(true);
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
