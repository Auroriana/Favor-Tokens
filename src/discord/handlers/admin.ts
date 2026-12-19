import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
} from 'discord.js';
import { BotContext, isAdminMember } from '../context.js';
import { buildCustomId } from '../custom-ids.js';
import { getCurrentSeasonId } from '../../db/database.js';
import { SeasonService, SeasonResetBlockers } from '../../services/season.js';
import { AuditService } from '../../services/audit.js';
import { LeaderboardService } from '../../services/leaderboard.js';
import { logger } from '../../logger.js';

function formatBlockersList(blockers: SeasonResetBlockers): string {
  const lines: string[] = [];
  for (const t of blockers.trades) {
    const label = t.is_private === 1 ? `Private Favor #${t.id}` : `${t.kind === 'bounty' ? 'Bounty' : 'Favor'} #${t.id}`;
    lines.push(`• ${label} — \`${t.status}\``);
  }
  for (const w of blockers.wagers) {
    lines.push(`• Wager #${w.id} — \`${w.status}\``);
  }
  for (const v of blockers.votes) {
    lines.push(`• Vote #${v.id} (${v.vote_type}) — \`${v.status}\``);
  }
  return lines.slice(0, 25).join('\n') + (lines.length > 25 ? `\n...and ${lines.length - 25} more.` : '');
}

function checkAdmin(interaction: ChatInputCommandInteraction | ButtonInteraction, ctx: BotContext): boolean {
  const member = interaction.member as GuildMember | null;
  return isAdminMember(member?.roles ?? null, ctx.env.adminRoleId);
}

export async function handleSeasonResetCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  if (!checkAdmin(interaction, ctx)) {
    await interaction.reply({
      content: 'Only members with the configured Admin role can run `/favor season-reset`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const seasonService = new SeasonService(ctx.db, ctx.economy, ctx.clock, ctx.cfg);
  const blockers = seasonService.getBlockers();
  if (blockers.trades.length > 0 || blockers.wagers.length > 0 || blockers.votes.length > 0) {
    await interaction.reply({
      content:
        `Cannot reset season while non-terminal trades, wagers, or open votes exist:\n` +
        formatBlockersList(blockers),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const seasonId = getCurrentSeasonId(ctx.db);
  const lb = new LeaderboardService(ctx.db).computeLeaderboard(seasonId);
  const favorsWinners =
    lb.mostFavorsWinners.length > 0
      ? lb.mostFavorsWinners.map((w) => `<@${w.userId}> (${w.favorsCompletedCapped})`).join(', ')
      : 'None';
  const burnWinners =
    lb.mostBurnedWinners.length > 0
      ? lb.mostBurnedWinners.map((w) => `<@${w.userId}> (${w.tokensBurned})`).join(', ')
      : 'None';

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCustomId('reset_step1', seasonId))
      .setLabel(`Confirm Season ${seasonId} Reset (Step 1/2)`)
      .setStyle(ButtonStyle.Primary),
  );

  await interaction.reply({
    content:
      `**Season ${seasonId} Reset Preview**\n` +
      `• Most Favors Completed: ${favorsWinners}\n` +
      `• Most Tokens Burned: ${burnWinners}\n\n` +
      `This will snapshot all active members' stats & balances, reset balances to **${ctx.cfg.JOIN_GRANT}**, clear all locks/lockouts, and advance to **Season ${seasonId + 1}**.\n` +
      `Click below to proceed to final confirmation.`,
    components: [row],
    flags: MessageFlags.Ephemeral,
  });
}

export async function handleSeasonResetButton(
  interaction: ButtonInteraction,
  action: 'reset_step1' | 'reset_step2',
  seasonId: number,
  ctx: BotContext,
): Promise<void> {
  if (!checkAdmin(interaction, ctx)) {
    await interaction.reply({
      content: 'Admin role required.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const seasonService = new SeasonService(ctx.db, ctx.economy, ctx.clock, ctx.cfg);

  if (action === 'reset_step1') {
    const currentSeason = getCurrentSeasonId(ctx.db);
    if (currentSeason !== seasonId) {
      await interaction.update({
        content: `Season ${seasonId} has already been reset (current season is ${currentSeason}).`,
        components: [],
      });
      return;
    }
    const blockers = seasonService.getBlockers();
    if (blockers.trades.length > 0 || blockers.wagers.length > 0 || blockers.votes.length > 0) {
      await interaction.update({
        content: `Reset blocked — open items appeared:\n${formatBlockersList(blockers)}`,
        components: [],
      });
      return;
    }

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildCustomId('reset_step2', seasonId))
        .setLabel(`FINAL CONFIRM: Reset Season ${seasonId} → ${seasonId + 1}`)
        .setStyle(ButtonStyle.Danger),
    );
    await interaction.update({
      content:
        `⚠️ **FINAL CONFIRMATION (Step 2/2)**\n` +
        `Click the red button below to finalize **Season ${seasonId}**, snapshot stats, reset all active balances to **${ctx.cfg.JOIN_GRANT}**, and announce winners in the ledger.`,
      components: [row],
    });
    return;
  }

  // reset_step2
  const res = seasonService.executeSeasonReset(seasonId);
  if (!res.ok) {
    await interaction.update({
      content: `Reset refused — non-terminal items exist:\n${formatBlockersList(res.blockers)}`,
      components: [],
    });
    return;
  }

  if (res.alreadyReset) {
    await interaction.update({
      content: `Season ${seasonId} was already reset (idempotent no-op; current season is ${res.currentSeasonId}).`,
      components: [],
    });
    return;
  }

  logger.info('season_reset_completed', {
    oldSeasonId: res.oldSeasonId,
    newSeasonId: res.newSeasonId,
    resetUserCount: res.resetUserCount,
    adminId: interaction.user.id,
  });

  const favorsText =
    res.leaderboard.mostFavorsWinners.length > 0
      ? res.leaderboard.mostFavorsWinners
          .map(
            (w) =>
              `<@${w.userId}> (${w.favorsCompletedCapped} pair-capped favors, ${w.uniqueRequestors} unique requestors)`,
          )
          .join(', ')
      : 'No winner';

  const burnText =
    res.leaderboard.mostBurnedWinners.length > 0
      ? res.leaderboard.mostBurnedWinners
          .map((w) => `<@${w.userId}> (${w.tokensBurned} tokens burned)`)
          .join(', ')
      : 'No winner';

  const announcement =
    `🎉 **Season ${res.oldSeasonId} Complete — Welcome to Season ${res.newSeasonId}!**\n` +
    `🏆 **Most Favors Completed:** ${favorsText}\n` +
    `🔥 **Most Tokens Burned:** ${burnText}\n` +
    `All ${res.resetUserCount} active member(s) have been reset to **${ctx.cfg.JOIN_GRANT}** tokens (locks and lockouts cleared).`;

  await ctx.ledger?.postSeasonReset(announcement);

  await interaction.update({
    content: `Season ${res.oldSeasonId} reset complete! ${res.resetUserCount} member(s) reset to ${ctx.cfg.JOIN_GRANT} tokens. Winners announced in the ledger.`,
    components: [],
  });
}

export async function handleAdminAuditCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  if (!checkAdmin(interaction, ctx)) {
    await interaction.reply({
      content: 'Only members with the configured Admin role can run `/favor admin-audit`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const audit = new AuditService(ctx.db, ctx.economy).runAudit();

  const consistencyText = audit.consistency.ok
    ? `✅ OK (${audit.consistency.checkedUsers} users verified against ledger_events & active escrows)`
    : `❌ ${audit.consistency.issues.length} issue(s):\n` +
      audit.consistency.issues
        .slice(0, 10)
        .map((i) => `• <@${i.userId}> ${i.kind}: expected ${i.expected}, actual ${i.actual}`)
        .join('\n');

  const pairText =
    audit.reciprocalPairs.length > 0
      ? audit.reciprocalPairs
          .slice(0, 10)
          .map(
            (p) =>
              `• <@${p.userA}> ↔ <@${p.userB}>: ${p.aToBCount}/${p.bToACount} trades, ${p.tokensAToB}/${p.tokensBToA} tokens (net Δ=${p.netTransfer}${p.isNetZero ? ' **NET-ZERO**' : ''})`,
          )
          .join('\n')
      : 'None detected.';

  const unusualText =
    audit.unusualTitleActivity.length > 0
      ? audit.unusualTitleActivity
          .slice(0, 10)
          .map((f) => `• [${f.kind}] ${f.detail}`)
          .join('\n')
      : 'None detected.';

  const t = audit.telemetry;
  const avgTtaMin =
    t.avgTimeToAcceptMs !== null ? `${(t.avgTimeToAcceptMs / 60_000).toFixed(1)} min` : 'N/A';

  const telemetryText =
    `Trades by state: \`${JSON.stringify(t.tradeCounts)}\`\n` +
    `Wagers by state: \`${JSON.stringify(t.wagerCounts)}\`\n` +
    `Perk burns: **${t.perkBurnsTotal}** | Bonus mints: **${t.bonusMintsTotal}**\n` +
    `Avg time-to-accept: **${avgTtaMin}** | Dispute rate: **${(t.disputeRate * 100).toFixed(1)}%** | Daily snapshots: **${t.dailySnapshotDays}** day(s)`;

  const embed = new EmbedBuilder()
    .setTitle(`Admin Audit — Season ${audit.seasonId} (Private)`)
    .setColor(audit.consistency.ok ? 0x2ecc71 : 0xe74c3c)
    .addFields(
      { name: 'Ledger Consistency', value: consistencyText },
      { name: 'Reciprocal / Net-Zero Pairs', value: pairText },
      { name: 'Unusual Title Activity', value: unusualText },
      { name: 'Season 2 Telemetry', value: telemetryText },
    )
    .setFooter({ text: 'Ephemeral admin-only view. Anomalies are never posted publicly.' });

  await interaction.reply({
    embeds: [embed],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}
