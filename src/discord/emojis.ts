import { Guild } from 'discord.js';
import { logger } from '../logger.js';

export interface EmojiPalette {
  star: string;
  heart: string;
  bow: string;
  butterfly: string;
  planet: string;
  teddy: string;
  whale: string;
  wing: string;
}

export const DEFAULT_EMOJIS: EmojiPalette = {
  star: '✦',
  heart: '🩵',
  bow: '🎀',
  butterfly: '🦋',
  planet: '🪐',
  teddy: '🧸',
  whale: '🐋',
  wing: '🪽',
};

const EMOJI_NAMES: Record<keyof EmojiPalette, string> = {
  star: 'starblue',
  heart: 'blueheart',
  bow: 'bluebow',
  butterfly: 'bluebutterfly',
  planet: 'blueplanet',
  teddy: 'blueteddy',
  whale: 'bluewhale',
  wing: 'bluewing',
};

/**
 * Resolves custom guild emojis by name into Discord markup (<:name:id> or <a:name:id>),
 * falling back to matching unicode emojis if any are absent.
 */
export function buildEmojiPaletteFromMap(
  emojiByName: Map<string, string>,
): EmojiPalette {
  const get = (key: keyof EmojiPalette): string =>
    emojiByName.get(EMOJI_NAMES[key]) ?? DEFAULT_EMOJIS[key];

  return {
    star: get('star'),
    heart: get('heart'),
    bow: get('bow'),
    butterfly: get('butterfly'),
    planet: get('planet'),
    teddy: get('teddy'),
    whale: get('whale'),
    wing: get('wing'),
  };
}

export async function resolveGuildEmojis(guild: Guild | null): Promise<EmojiPalette> {
  if (!guild) return { ...DEFAULT_EMOJIS };

  try {
    const fetched = await guild.emojis.fetch();
    const byName = new Map<string, string>();
    for (const emoji of fetched.values()) {
      if (emoji.name) {
        byName.set(emoji.name.toLowerCase(), emoji.toString());
      }
    }

    const palette = buildEmojiPaletteFromMap(byName);
    const matched = (Object.keys(EMOJI_NAMES) as Array<keyof EmojiPalette>).filter((k) =>
      byName.has(EMOJI_NAMES[k]),
    );
    logger.info('guild_emojis_resolved', { matchedCount: matched.length, matched });
    return palette;
  } catch (err) {
    logger.warn('guild_emojis_fetch_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...DEFAULT_EMOJIS };
  }
}
