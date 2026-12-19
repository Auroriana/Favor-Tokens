import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface EconomyConfig {
  readonly TIMEZONE: string;
  readonly JOIN_GRANT: number;
  readonly DEBT_FLOOR: number;
  readonly SOFT_CAP: number;
  readonly BONUS_AMOUNT: number;
  readonly BONUS_MONTHLY_CAP: number | null;
  readonly FLAKE_FINE: number;
  readonly FLAKE_LOCKOUT_DAYS: number;
  readonly FLAKE_LOCKOUT_MS: number;
  readonly SEASON_LENGTH_MONTHS: number;
  readonly MAX_OPEN_REQUESTS: number;
  readonly VOTE_QUORUM: number;
  readonly VOTE_EXPIRY_MS: number;
  readonly PENDING_EXPIRY_MS: number;
  readonly ACCEPTED_START_EXPIRY_MS: number;
  readonly COMPLETE_CONFIRM_MS: number;
  readonly FLAKE_RESPONSE_MS: number;
  readonly STARTED_TIMEOUT_MS: number;
  readonly WAGER_POSTED_EXPIRY_MS: number;
  readonly WAGER_CONFIRM_MS: number;
  readonly REMINDER_BEFORE_LONG_MS: number;
  readonly REMINDER_BEFORE_SHORT_MS: number;
  readonly NICKNAME_PERK_DURATION_MS: number;
  readonly TICK_INTERVAL_MS: number;
  readonly BACKUP_RETENTION_COUNT: number;
}

export const ECONOMY: EconomyConfig = {
  TIMEZONE: 'Asia/Manila',
  JOIN_GRANT: 5,
  DEBT_FLOOR: -2,
  SOFT_CAP: 12,
  BONUS_AMOUNT: 1,
  BONUS_MONTHLY_CAP: 2,
  FLAKE_FINE: 1,
  FLAKE_LOCKOUT_DAYS: 7,
  FLAKE_LOCKOUT_MS: 7 * DAY_MS,
  SEASON_LENGTH_MONTHS: 3,
  MAX_OPEN_REQUESTS: 3,
  VOTE_QUORUM: 2,
  VOTE_EXPIRY_MS: 48 * HOUR_MS,
  PENDING_EXPIRY_MS: 48 * HOUR_MS,
  ACCEPTED_START_EXPIRY_MS: 72 * HOUR_MS,
  COMPLETE_CONFIRM_MS: 48 * HOUR_MS,
  FLAKE_RESPONSE_MS: 24 * HOUR_MS,
  STARTED_TIMEOUT_MS: 7 * DAY_MS,
  WAGER_POSTED_EXPIRY_MS: 48 * HOUR_MS,
  WAGER_CONFIRM_MS: 48 * HOUR_MS,
  REMINDER_BEFORE_LONG_MS: 24 * HOUR_MS,
  REMINDER_BEFORE_SHORT_MS: 6 * HOUR_MS,
  NICKNAME_PERK_DURATION_MS: 7 * DAY_MS,
  TICK_INTERVAL_MS: 60 * 1000,
  BACKUP_RETENTION_COUNT: 14,
};

export interface EnvConfig {
  discordToken: string;
  clientId: string;
  guildId: string;
  ledgerChannelId: string;
  adminRoleId: string;
  dbPath: string;
  backupDir: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export function loadEnvConfig(): EnvConfig {
  dotenv.config();

  const required = [
    'DISCORD_TOKEN',
    'CLIENT_ID',
    'GUILD_ID',
    'LEDGER_CHANNEL_ID',
    'ADMIN_ROLE_ID',
  ] as const;

  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const rawLevel = (process.env.LOG_LEVEL ?? 'info').toLowerCase();
  const logLevel =
    rawLevel === 'debug' || rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'error'
      ? rawLevel
      : 'info';

  return {
    discordToken: process.env.DISCORD_TOKEN!,
    clientId: process.env.CLIENT_ID!,
    guildId: process.env.GUILD_ID!,
    ledgerChannelId: process.env.LEDGER_CHANNEL_ID!,
    adminRoleId: process.env.ADMIN_ROLE_ID!,
    dbPath: process.env.DB_PATH || './data/favor-tokens.db',
    backupDir: process.env.BACKUP_DIR || './data/backups',
    logLevel,
  };
}

export interface PerkCooldown {
  maxUses: number;
  period: 'day' | 'week' | 'month';
}

export interface PerkDefinition {
  name: string;
  cost: number;
  requiresTarget: boolean;
  durationDays?: number;
  cooldown: PerkCooldown | null;
  description: string;
}

export function loadPerks(perksPath = path.resolve(process.cwd(), 'perks.json')): PerkDefinition[] {
  const raw = fs.readFileSync(perksPath, 'utf-8');
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('perks.json must contain a JSON array');
  }
  const perks: PerkDefinition[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Invalid perk entry in perks.json');
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.name !== 'string' || !obj.name.trim()) {
      throw new Error('Perk name must be a non-empty string');
    }
    if (seen.has(obj.name)) {
      throw new Error(`Duplicate perk name in perks.json: ${obj.name}`);
    }
    seen.add(obj.name);
    if (typeof obj.cost !== 'number' || !Number.isInteger(obj.cost) || obj.cost <= 0) {
      throw new Error(`Perk ${obj.name} cost must be a positive integer`);
    }
    if (typeof obj.requiresTarget !== 'boolean') {
      throw new Error(`Perk ${obj.name} requiresTarget must be a boolean`);
    }
    if (typeof obj.description !== 'string' || !obj.description.trim()) {
      throw new Error(`Perk ${obj.name} description must be a non-empty string`);
    }
    let cooldown: PerkCooldown | null = null;
    if (obj.cooldown !== null && obj.cooldown !== undefined) {
      const cd = obj.cooldown as Record<string, unknown>;
      if (
        typeof cd.maxUses !== 'number' ||
        !Number.isInteger(cd.maxUses) ||
        cd.maxUses <= 0 ||
        (cd.period !== 'day' && cd.period !== 'week' && cd.period !== 'month')
      ) {
        throw new Error(`Perk ${obj.name} has invalid cooldown configuration`);
      }
      cooldown = { maxUses: cd.maxUses, period: cd.period };
    }
    const durationDays =
      typeof obj.durationDays === 'number' && obj.durationDays > 0 ? obj.durationDays : undefined;

    perks.push({
      name: obj.name,
      cost: obj.cost,
      requiresTarget: obj.requiresTarget,
      durationDays,
      cooldown,
      description: obj.description,
    });
  }
  return perks;
}
