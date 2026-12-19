import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'discord.js';
import { DB, getMeta, setMeta } from '../db/database.js';
import { logger } from '../logger.js';

const DEFAULT_AVATAR_PATH = path.resolve(process.cwd(), 'assets', 'bot-avatar.png');
const META_KEY = 'bot_avatar_sha256';

/**
 * Applies assets/bot-avatar.png as the bot's Discord profile picture on startup
 * only when the file hash has changed (prevents hitting Discord's avatar rate limit).
 */
export async function syncBotAvatar(
  client: Client,
  db: DB,
  avatarPath: string = DEFAULT_AVATAR_PATH,
): Promise<boolean> {
  if (!client.user) return false;
  if (!fs.existsSync(avatarPath)) {
    logger.debug('bot_avatar_file_missing', { avatarPath });
    return false;
  }

  const buffer = fs.readFileSync(avatarPath);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const previous = getMeta(db, META_KEY);
  if (previous === sha256) {
    return false;
  }

  try {
    await client.user.setAvatar(buffer);
    setMeta(db, META_KEY, sha256);
    logger.info('bot_avatar_updated', { avatarPath });
    return true;
  } catch (err) {
    logger.warn('bot_avatar_update_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
