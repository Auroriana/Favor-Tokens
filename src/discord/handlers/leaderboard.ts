import { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { BotContext } from '../context.js';
import { LeaderboardReport, LeaderboardService } from '../../services/leaderboard.js';
import { DEFAULT_EMOJIS, EmojiPalette } from '../emojis.js';
import { THEME } from '../theme.js';

export function buildLeaderboardEmbed(
  lb: LeaderboardReport,
  botAvatarUrl?: string,
  e: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const activeStats = lb.stats.filter(
    (s) => s.favorsCompletedRaw > 0 || s.tokensBurned > 0 || s.wagersWon > 0,
  );

  const topHelper =
    lb.mostFavorsWinners.length > 0
      ? lb.mostFavorsWinners
          .map(
            (w) =>
              `<@${w.userId}> · **${w.favorsCompletedCapped}** favor${w.favorsCompletedCapped === 1 ? '' : 's'} *(${w.uniqueRequestors} ${w.uniqueRequestors === 1 ? 'friend' : 'friends'})*`,
          )
          .join(', ')
      : '_up for grabs_';

  const topSpender =
    lb.mostBurnedWinners.length > 0
      ? lb.mostBurnedWinners
          .map((w) => `<@${w.userId}> · **${w.tokensBurned}** burned`)
          .join(', ')
      : '_up for grabs_';

  const lines: string[] = [
    `${e.teddy} **top helper** — ${topHelper}`,
    `${e.bow} **top spender** — ${topSpender}`,
    '',
  ];

  if (activeStats.length === 0) {
    lines.push(
      `╰ no activity yet this season — try \`/favor request\` or \`/favor bounty\` to kick things off ${e.heart}`,
    );
  } else {
    lines.push(`**rankings** ${e.star}`);
    const medals = ['01', '02', '03'];
    activeStats.slice(0, 12).forEach((s, i) => {
      const rank = medals[i] ?? String(i + 1).padStart(2, '0');
      const parts = [`**${s.favorsCompletedCapped}** favors`];
      if (s.tokensBurned > 0) parts.push(`**${s.tokensBurned}** burned`);
      if (s.wagersWon > 0) parts.push(`**${s.wagersWon}** wager${s.wagersWon === 1 ? '' : 's'}`);
      lines.push(`\`${rank}\` · <@${s.userId}> — ${parts.join(' · ')}`);
    });
  }

  const embed = new EmbedBuilder()
    .setColor(THEME.SKY)
    .setTitle(`↳ ˚ season ${lb.seasonId} · leaderboard ${e.planet}`)
    .setDescription(lines.join('\n'))
    .setFooter({ text: '1 counted favor per pair each week · only perk burns count' });

  if (botAvatarUrl) {
    embed.setThumbnail(botAvatarUrl);
  }

  return embed;
}

export async function handleLeaderboardCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const lb = new LeaderboardService(ctx.db).computeLeaderboard();
  const botAvatar = ctx.client.user?.displayAvatarURL({ size: 128 });
  const embed = buildLeaderboardEmbed(lb, botAvatar, ctx.emojis);

  await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}
