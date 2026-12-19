import { ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { BotContext } from '../context.js';
import { LeaderboardService } from '../../services/leaderboard.js';

export async function handleLeaderboardCommand(
  interaction: ChatInputCommandInteraction,
  ctx: BotContext,
): Promise<void> {
  const lb = new LeaderboardService(ctx.db).computeLeaderboard();

  const favorsTitleText =
    lb.mostFavorsWinners.length > 0
      ? lb.mostFavorsWinners
          .map(
            (w) =>
              `<@${w.userId}> — **${w.favorsCompletedCapped}** pair-capped (${w.uniqueRequestors} unique requestor(s))`,
          )
          .join('\n')
      : '_No completed favors yet this season._';

  const burnedTitleText =
    lb.mostBurnedWinners.length > 0
      ? lb.mostBurnedWinners
          .map((w) => `<@${w.userId}> — **${w.tokensBurned}** token(s) burned on perks`)
          .join('\n')
      : '_No perk tokens burned yet this season._';

  const rows = lb.stats
    .filter((s) => s.favorsCompletedRaw > 0 || s.tokensBurned > 0 || s.wagersWon > 0)
    .slice(0, 15)
    .map(
      (s, i) =>
        `${i + 1}. <@${s.userId}> — Capped Favors: **${s.favorsCompletedCapped}** (raw: ${s.favorsCompletedRaw}, unique reqs: ${s.uniqueRequestors}) | Burned: **${s.tokensBurned}** | Wagers Won: **${s.wagersWon}**`,
    );

  const embed = new EmbedBuilder()
    .setTitle(`Favor Tokens — Season ${lb.seasonId} Leaderboard`)
    .setColor(0xf1c40f)
    .addFields(
      { name: '🏆 Most Favors Completed (Pair-Capped)', value: favorsTitleText },
      { name: '🔥 Most Tokens Burned (Perks Only)', value: burnedTitleText },
      {
        name: 'Season Stats',
        value: rows.length > 0 ? rows.join('\n') : '_No activity recorded yet this season._',
      },
    )
    .setFooter({
      text: 'Pair cap: only the first completed favor/bounty per unordered user pair per Manila-week counts. Unspent balance never counts.',
    });

  // Public command (not ephemeral)
  await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}
