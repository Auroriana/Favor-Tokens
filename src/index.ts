import dns from 'node:dns';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { ECONOMY, loadEnvConfig, loadPerks } from './config.js';
import { openDatabase } from './db/database.js';
import { systemClock } from './time.js';
import { logger } from './logger.js';
import { EconomyService } from './services/economy.js';
import { TradeService } from './services/trades.js';
import { WagerService } from './services/wagers.js';
import { VoteService } from './services/votes.js';
import { TickService } from './services/tick.js';
import { PerkService } from './services/perks.js';
import { SeasonService } from './services/season.js';
import { BotContext } from './discord/context.js';
import { DiscordLedgerPoster } from './discord/ledger.js';
import { routeInteraction } from './discord/router.js';
import { runBackgroundTick } from './discord/tick-runner.js';
import { syncBotAvatar } from './discord/avatar.js';
import { DEFAULT_EMOJIS, resolveGuildEmojis } from './discord/emojis.js';
import { deployGuildCommands } from './deploy-commands.js';

dns.setDefaultResultOrder('ipv4first');

async function main(): Promise<void> {
  const env = loadEnvConfig();
  logger.setLevel(env.logLevel);

  const perks = loadPerks();
  const db = openDatabase(env.dbPath, systemClock);

  const economy = new EconomyService(db, systemClock, ECONOMY);
  const trades = new TradeService(db, economy, systemClock, ECONOMY);
  const wagers = new WagerService(db, economy, systemClock, ECONOMY);
  const votes = new VoteService(db, economy, wagers, systemClock, ECONOMY);
  const tick = new TickService(db, economy, wagers, votes, systemClock, ECONOMY);
  const perksService = new PerkService(db, economy, perks, systemClock, ECONOMY);
  const seasonService = new SeasonService(db, economy, systemClock, ECONOMY);

  // Startup consistency check
  const consistency = economy.verifyConsistency();
  if (!consistency.ok) {
    logger.error('startup_consistency_failed', {
      checkedUsers: consistency.checkedUsers,
      issueCount: consistency.issues.length,
      issues: consistency.issues,
    });
  } else {
    logger.info('startup_consistency_ok', { checkedUsers: consistency.checkedUsers });
  }

  // Only Guilds + GuildMembers intents (no MessageContent intent)
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
    rest: { timeout: 20_000 },
  });

  const ledger = new DiscordLedgerPoster(client, env.ledgerChannelId, ECONOMY, DEFAULT_EMOJIS);

  const ctx: BotContext = {
    client,
    db,
    clock: systemClock,
    cfg: ECONOMY,
    env,
    perks,
    economy,
    trades,
    wagers,
    votes,
    tick,
    perksService,
    emojis: { ...DEFAULT_EMOJIS },
    ledger,
  };

  let tickTimer: NodeJS.Timeout | null = null;
  let tickRunning = false;

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info('bot_ready', { tag: readyClient.user.tag, guildId: env.guildId });

    await syncBotAvatar(readyClient, db);

    try {
      const guild = await readyClient.guilds.fetch(env.guildId);
      const resolvedEmojis = await resolveGuildEmojis(guild);
      ctx.emojis = resolvedEmojis;
      ledger.setEmojis(resolvedEmojis);

      await guild.members.fetch();
      logger.info('guild_members_cached', { count: guild.members.cache.size });
    } catch (err) {
      logger.warn('guild_cache_warm_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await deployGuildCommands({
        token: env.discordToken,
        clientId: env.clientId,
        guildId: env.guildId,
        perks,
      });
    } catch (err) {
      logger.error('startup_command_deploy_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const executeTick = async () => {
      if (tickRunning) return;
      tickRunning = true;
      try {
        await runBackgroundTick(ctx);
      } catch (err) {
        logger.error('tick_loop_error', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        tickRunning = false;
      }
    };

    // Run one tick immediately on boot to catch anything due during downtime, then every 1 minute
    await executeTick();
    tickTimer = setInterval(executeTick, ECONOMY.TICK_INTERVAL_MS);
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    await routeInteraction(interaction, ctx);
  });

  client.on(Events.GuildMemberRemove, async (member) => {
    if (member.guild.id !== env.guildId) return;
    if (member.user?.bot) return;
    try {
      const res = seasonService.handleMemberLeave(member.id);
      if (res.archived) {
        logger.info('member_left_archived', {
          userId: member.id,
          voidedTrades: res.voidedTradeIds.length,
          voidedWagers: res.voidedWagerIds.length,
          voidedVotes: res.voidedVoteIds.length,
          forgivenDebt: res.forgivenDebt,
          removedBalance: res.removedBalance,
        });
      }
    } catch (err) {
      logger.error('member_leave_hook_error', {
        userId: member.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const shutdown = (signal: string) => {
    logger.info('bot_shutting_down', { signal });
    if (tickTimer) clearInterval(tickTimer);
    client.destroy();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await client.login(env.discordToken);
}

main().catch((err) => {
  logger.error('fatal_startup_error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
