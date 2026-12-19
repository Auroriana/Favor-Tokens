import { REST, Routes } from 'discord.js';
import { loadEnvConfig, loadPerks } from './config.js';
import { buildFavorCommand } from './discord/command-definitions.js';
import { logger } from './logger.js';

export async function deployGuildCommands(params: {
  token: string;
  clientId: string;
  guildId: string;
  perks: ReturnType<typeof loadPerks>;
}): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(params.token);
  const body = [buildFavorCommand(params.perks).toJSON()];
  await rest.put(Routes.applicationGuildCommands(params.clientId, params.guildId), { body });
  logger.info('guild_commands_deployed', { guildId: params.guildId, commandCount: body.length });
}

// Allow running directly via `npm run deploy`
if (import.meta.url === `file://${process.argv[1]}`) {
  const env = loadEnvConfig();
  const perks = loadPerks();
  deployGuildCommands({
    token: env.discordToken,
    clientId: env.clientId,
    guildId: env.guildId,
    perks,
  }).catch((err) => {
    logger.error('deploy_commands_failed', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });
}
