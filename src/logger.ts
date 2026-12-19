export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REDACTED_KEYS = new Set([
  'description',
  'privateDescription',
  'privateText',
  'taskText',
  'token',
  'discordToken',
]);

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (REDACTED_KEYS.has(key)) {
      clean[key] = '[REDACTED]';
    } else if (value instanceof Error) {
      clean[key] = { name: value.name, message: value.message, stack: value.stack };
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export class Logger {
  private minWeight: number;

  constructor(level: LogLevel = 'info') {
    this.minWeight = LEVEL_WEIGHT[level];
  }

  setLevel(level: LogLevel): void {
    this.minWeight = LEVEL_WEIGHT[level];
  }

  private emit(level: LogLevel, event: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < this.minWeight) return;
    const payload = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(meta ? { meta: sanitizeMeta(meta) } : {}),
    };
    const line = JSON.stringify(payload);
    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  debug(event: string, meta?: Record<string, unknown>): void {
    this.emit('debug', event, meta);
  }

  info(event: string, meta?: Record<string, unknown>): void {
    this.emit('info', event, meta);
  }

  warn(event: string, meta?: Record<string, unknown>): void {
    this.emit('warn', event, meta);
  }

  error(event: string, meta?: Record<string, unknown>): void {
    this.emit('error', event, meta);
  }
}

export const logger = new Logger((process.env.LOG_LEVEL as LogLevel) || 'info');
