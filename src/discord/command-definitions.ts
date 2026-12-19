import { SlashCommandBuilder } from 'discord.js';
import { PerkDefinition } from '../config.js';

export function buildFavorCommand(perks: PerkDefinition[]): SlashCommandBuilder {
  const cmd = new SlashCommandBuilder()
    .setName('favor')
    .setDescription('Favor Tokens economy commands');

  cmd.addSubcommand((sub) =>
    sub
      .setName('request')
      .setDescription('Request a direct favor from another member (escrow locks immediately)')
      .addUserOption((opt) =>
        opt.setName('user').setDescription('Member to request the favor from').setRequired(true),
      )
      .addIntegerOption((opt) =>
        opt.setName('amount').setDescription('Token reward amount').setMinValue(1).setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('description')
          .setDescription('What favor you are requesting')
          .setMaxLength(500)
          .setRequired(true),
      )
      .addBooleanOption((opt) =>
        opt
          .setName('private')
          .setDescription('Keep this favor private (DM target; hidden from public ledger)')
          .setRequired(true),
      ),
  );

  cmd.addSubcommand((sub) =>
    sub
      .setName('bounty')
      .setDescription('Post a public open bounty (first eligible member to claim takes it)')
      .addIntegerOption((opt) =>
        opt.setName('amount').setDescription('Token reward amount').setMinValue(1).setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('description')
          .setDescription('Bounty task description')
          .setMaxLength(500)
          .setRequired(true),
      ),
  );

  cmd.addSubcommand((sub) =>
    sub
      .setName('wager')
      .setDescription('Challenge a member to a 1v1 token wager')
      .addUserOption((opt) =>
        opt.setName('user').setDescription('Opponent for the wager').setRequired(true),
      )
      .addIntegerOption((opt) =>
        opt.setName('amount').setDescription('Stake per player').setMinValue(1).setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('description')
          .setDescription('Wager terms / condition')
          .setMaxLength(500)
          .setRequired(true),
      ),
  );

  cmd.addSubcommand((sub) =>
    sub
      .setName('perk')
      .setDescription('Burn tokens to redeem a server perk')
      .addStringOption((opt) => {
        const option = opt
          .setName('name')
          .setDescription('Perk to redeem')
          .setRequired(true);
        for (const perk of perks.slice(0, 25)) {
          option.addChoices({
            name: `${perk.name} (${perk.cost} tokens)`,
            value: perk.name,
          });
        }
        return option;
      })
      .addUserOption((opt) =>
        opt.setName('target').setDescription('Target member (required for targeted perks)').setRequired(false),
      ),
  );

  cmd.addSubcommand((sub) =>
    sub
      .setName('bonus')
      .setDescription('Propose a +1 Group Bonus vote for another member')
      .addUserOption((opt) =>
        opt.setName('user').setDescription('Beneficiary member').setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('reason')
          .setDescription('Why they deserve a Group Bonus')
          .setMaxLength(500)
          .setRequired(true),
      ),
  );

  cmd.addSubcommand((sub) =>
    sub.setName('inbox').setDescription('View your pending, active, and awaiting-action trades'),
  );

  cmd.addSubcommand((sub) =>
    sub.setName('balance').setDescription('Check your balance, locked escrow, DM status, and caps'),
  );

  cmd.addSubcommand((sub) =>
    sub.setName('leaderboard').setDescription('View current season titles and stats'),
  );

  cmd.addSubcommand((sub) =>
    sub.setName('setup').setDescription('Test DMs, record DM status, and configure nickname perk opt-out'),
  );

  cmd.addSubcommand((sub) =>
    sub.setName('help').setDescription('Quick guide on how Favor Tokens works'),
  );

  cmd.addSubcommand((sub) =>
    sub
      .setName('season-reset')
      .setDescription('Admin only: snapshot season stats and reset balances to starting grant'),
  );

  cmd.addSubcommand((sub) =>
    sub
      .setName('admin-audit')
      .setDescription('Admin only: private consistency check, pair audit, and telemetry'),
  );

  return cmd;
}
