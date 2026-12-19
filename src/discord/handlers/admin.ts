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
import { buildNoticeEmbed, THEME, tokensText } from '../theme.js';
import { logger } from '../../logger.js';

function formatBlockersList(blockers: SeasonResetBlockers): string {
  const lines: string[] = [];
  for (const t of blockers.trades) {
    const label = t.is_private === 1 ? `private favor #${t.id}` : `${t.kind === 'bounty' ? 'bounty' : 'favor'} #${t.id}`;
    lines.push(`╰ ${label} — \`${t.status}\``);
  }
  for (const w of blockers.wagers) {
    lines.push(`╰ wager #${w.id} — \`${w.status}\``);
  }
  for (const v of blockers.votes) {
    lines.push(`╰ vote #${v.id} (${v.vote_type}) — \`${v.status}\``);
  }
  return lines.slice(0, 25).join('\n') + (lines.length > 25 ? `\n╰ ...and ${lines.length - 25} more` : '');
}

function checkAdmin(interaction: ChatInputCommandInteraction | ButtonInteraction, ctx: BotContext): boolean {
  const member = interaction.member as GuildMember | null;
  return isAdminMember(member?.roles ?? null, ctx.env.adminRoleId);
}

export async function handleSeasonResetCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  if (!checkAdmin(interaction, ctx)) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('admin only', 'only members with the Admin role can run `/favor season-reset`.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const seasonService = new SeasonService(ctx.db, ctx.economy, ctx.clock, ctx.cfg);
  const blockers = seasonService.getBlockers();
  if (blockers.trades.length > 0 || blockers.wagers.length > 0 || blockers.votes.length > 0) {
    await interaction.reply({
      embeds: [
        buildNoticeEmbed(
          'reset blocked · open items remaining',
          `finish or cancel these before resetting the season:\n\n${formatBlockersList(blockers)}`,
          'warn',
          undefined,
          e,
        ),
      ],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const seasonId = getCurrentSeasonId(ctx.db);
  const lb = new LeaderboardService(ctx.db).computeLeaderboard(seasonId);
  const favorsWinners =
    lb.mostFavorsWinners.length > 0
      ? lb.mostFavorsWinners.map((w) => `<@${w.userId}> (${w.favorsCompletedCapped})`).join(', ')
      : '_none_';
  const burnWinners =
    lb.mostBurnedWinners.length > 0
      ? lb.mostBurnedWinners.map((w) => `<@${w.userId}> (${w.tokensBurned})`).join(', ')
      : '_none_';

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCustomId('reset_step1', seasonId))
      .setLabel(`Confirm Season ${seasonId} Reset (1/2)`)
      .setStyle(ButtonStyle.Primary),
  );

  await interaction.reply({
    embeds: [
      buildNoticeEmbed(
        `season ${seasonId} reset preview ${e.planet}`,
        [
          `${e.teddy} **top helper:** ${favorsWinners}`,
          `${e.bow} **top spender:** ${burnWinners}`,
          '',
          `╰ snapshots all stats & wallets, resets everyone to **${tokensText(ctx.cfg.JOIN_GRANT)}**, clears lockouts, and starts **season ${seasonId + 1}**.`,
        ].join('\n'),
        'info',
        undefined,
        e,
      ),
    ],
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
  const e = ctx.emojis;
  if (!checkAdmin(interaction, ctx)) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('admin only', 'admin role required.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const seasonService = new SeasonService(ctx.db, ctx.economy, ctx.clock, ctx.cfg);

  if (action === 'reset_step1') {
    const currentSeason = getCurrentSeasonId(ctx.db);
    if (currentSeason !== seasonId) {
      await interaction.update({
        embeds: [
          buildNoticeEmbed(
            'already reset',
            `season ${seasonId} was already reset (current season is **${currentSeason}**).`,
            'info',
            undefined,
            e,
          ),
        ],
        components: [],
      });
      return;
    }
    const blockers = seasonService.getBlockers();
    if (blockers.trades.length > 0 || blockers.wagers.length > 0 || blockers.votes.length > 0) {
      await interaction.update({
        embeds: [
          buildNoticeEmbed(
            'reset blocked',
            `open items appeared:\n\n${formatBlockersList(blockers)}`,
            'warn',
            undefined,
            e,
          ),
        ],
        components: [],
      });
      return;
    }

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildCustomId('reset_step2', seasonId))
        .setLabel(`FINAL CONFIRM: Season ${seasonId} → ${seasonId + 1}`)
        .setStyle(ButtonStyle.Danger),
    );
    await interaction.update({
      embeds: [
        buildNoticeEmbed(
          'final confirmation (2/2)',
          `tap below to finalize **season ${seasonId}**, snapshot stats, reset everyone to **${tokensText(ctx.cfg.JOIN_GRANT)}**, and announce winners in \`#favor-ledger\`.`,
          'warn',
          undefined,
          e,
        ),
      ],
      components: [row],
    });
    return;
  }

  const res = seasonService.executeSeasonReset(seasonId);
  if (!res.ok) {
    await interaction.update({
      embeds: [
        buildNoticeEmbed(
          'reset refused',
          `open items exist:\n\n${formatBlockersList(res.blockers)}`,
          'warn',
          undefined,
          e,
        ),
      ],
      components: [],
    });
    return;
  }

  if (res.alreadyReset) {
    await interaction.update({
      embeds: [
        buildNoticeEmbed(
          'already reset',
          `season ${seasonId} was already reset (idempotent no-op · current season: **${res.currentSeasonId}**).`,
          'info',
          undefined,
          e,
        ),
      ],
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
              `<@${w.userId}> (**${w.favorsCompletedCapped}** favors, ${w.uniqueRequestors} friends)`,
          )
          .join(', ')
      : '_no winner_';

  const burnText =
    res.leaderboard.mostBurnedWinners.length > 0
      ? res.leaderboard.mostBurnedWinners
          .map((w) => `<@${w.userId}> (**${w.tokensBurned}** burned)`)
          .join(', ')
      : '_no winner_';

  const announcement = [
    `${e.planet} **Season ${res.oldSeasonId} Wrapped — Welcome to Season ${res.newSeasonId}!** ${e.heart}`,
    `╰ ${e.teddy} **Top Helper:** ${favorsText}`,
    `╰ ${e.bow} **Top Spender:** ${burnText}`,
    `All ${res.resetUserCount} active member(s) have been reset to **${tokensText(ctx.cfg.JOIN_GRANT)}**.`,
  ].join('\n');

  await ctx.ledger?.postSeasonReset(announcement);

  await interaction.update({
    embeds: [
      buildNoticeEmbed(
        `season ${res.oldSeasonId} reset complete`,
        `${res.resetUserCount} member(s) reset to **${tokensText(ctx.cfg.JOIN_GRANT)}** · winners announced in \`#favor-ledger\`.`,
        'success',
        undefined,
        e,
      ),
    ],
    components: [],
  });
}

export async function handleAdminAuditCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const e = ctx.emojis;
  if (!checkAdmin(interaction, ctx)) {
    await interaction.reply({
      embeds: [buildNoticeEmbed('admin only', 'only members with the Admin role can run `/favor admin-audit`.', 'error', undefined, e)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const audit = new AuditService(ctx.db, ctx.economy).runAudit();

  const consistencyText = audit.consistency.ok
    ? `✓ ok (${audit.consistency.checkedUsers} users verified)`
    : `✕ ${audit.consistency.issues.length} issue(s):\n` +
      audit.consistency.issues
        .slice(0, 10)
        .map((i) => `╰ <@${i.userId}> ${i.kind}: expected ${i.expected}, actual ${i.actual}`)
        .join('\n');

  const pairText =
    audit.reciprocalPairs.length > 0
      ? audit.reciprocalPairs
          .slice(0, 10)
          .map(
            (p) =>
              `╰ <@${p.userA}> ↔ <@${p.userB}>: ${p.aToBCount}/${p.bToACount} deals, ${p.tokensAToB}/${p.tokensBToA} tokens (net Δ=${p.netTransfer}${p.isNetZero ? ' **NET-ZERO**' : ''})`,
          )
          .join('\n')
      : '╰ none detected';

  const unusualText =
    audit.unusualTitleActivity.length > 0
      ? audit.unusualTitleActivity
          .slice(0, 10)
          .map((f) => `╰ [${f.kind}] ${f.detail}`)
          .join('\n')
      : '╰ none detected';

  const t = audit.telemetry;
  const avgTtaMin =
    t.avgTimeToAcceptMs !== null ? `${(t.avgTimeToAcceptMs / 60_000).toFixed(1)} min` : 'n/a';

  const telemetryText = [
    `╰ trades: \`${JSON.stringify(t.tradeCounts)}\``,
    `╰ wagers: \`${JSON.stringify(t.wagerCounts)}\``,
    `╰ perk burns: **${t.perkBurnsTotal}** · bonus mints: **${t.bonusMintsTotal}**`,
    `╰ avg accept time: **${avgTtaMin}** · dispute rate: **${(t.disputeRate * 100).toFixed(1)}%** · snapshots: **${t.dailySnapshotDays}d**`,
  ].join('\n');

  const embed = new EmbedBuilder()
    .setTitle(`↳ ˚ admin audit · season ${audit.seasonId} ${e.planet}`)
    .setColor(audit.consistency.ok ? THEME.SKY : THEME.ALERT)
    .setDescription(
      [
        `**01 · ledger consistency** ${e.star}`,
        `╰ ${consistencyText}`,
        '',
        `**02 · reciprocal / net-zero pairs** ${e.wing}`,
        pairText,
        '',
        `**03 · unusual title activity** ${e.butterfly}`,
        unusualText,
        '',
        `**04 · season 2 telemetry** ${e.whale}`,
        telemetryText,
      ].join('\n'),
    )
    .setFooter({ text: 'private admin view · never posted publicly' });

  await interaction.reply({
    embeds: [embed],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}
