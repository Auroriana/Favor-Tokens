import { EmbedBuilder } from 'discord.js';
import { DEFAULT_EMOJIS, EmojiPalette } from './emojis.js';

/**
 * Unified luminous blue aesthetic matching the server's pastel sky/ocean theme.
 */
export const THEME = {
  SKY: 0x8cb8ff, // Primary signature pastel sky-periwinkle blue
  ICE: 0xb4d4ff, // Soft frost blue for pending / help / setup
  AZURE: 0x5b9bff, // Crisp azure for active deals / wagers / votes
  SAPPHIRE: 0x0f5ea8, // Rich #0f5ea8 ocean blue matching the bot avatar
  INDIGO: 0x6b7bff, // Periwinkle-indigo for disputes & voting
  SLATE: 0x64748b, // Cool blue-slate for closed / expired / cancelled / void
  ALERT: 0xe57399, // Soft rose for flake penalties / lockouts / errors
} as const;

export type NoticeTone = 'info' | 'success' | 'warn' | 'error';

const TONE_COLOR: Record<NoticeTone, number> = {
  info: THEME.SKY,
  success: THEME.SAPPHIRE,
  warn: THEME.INDIGO,
  error: THEME.ALERT,
};

export function tokensText(amount: number): string {
  return amount === 1 ? '1 token' : `${amount} tokens`;
}

export function buildNoticeEmbed(
  title: string,
  description: string,
  tone: NoticeTone = 'info',
  footer?: string,
  emojis: EmojiPalette = DEFAULT_EMOJIS,
): EmbedBuilder {
  const prefix =
    tone === 'success'
      ? emojis.heart
      : tone === 'warn'
        ? emojis.wing
        : tone === 'error'
          ? emojis.butterfly
          : emojis.star;

  const embed = new EmbedBuilder()
    .setColor(TONE_COLOR[tone])
    .setTitle(`${prefix} ${title}`)
    .setDescription(description);
  if (footer) {
    embed.setFooter({ text: footer });
  }
  return embed;
}
