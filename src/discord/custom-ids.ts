export interface ParsedCustomId {
  prefix: 'favor';
  action: string;
  id: string;
  extra?: string;
}

export function buildCustomId(action: string, id: string | number, extra?: string): string {
  return extra !== undefined ? `favor:${action}:${id}:${extra}` : `favor:${action}:${id}`;
}

export function parseCustomId(customId: string): ParsedCustomId | null {
  const parts = customId.split(':');
  if (parts.length < 3 || parts[0] !== 'favor') return null;
  const [, action, id, extra] = parts;
  if (!action || !id) return null;
  return {
    prefix: 'favor',
    action,
    id,
    ...(extra !== undefined ? { extra } : {}),
  };
}
