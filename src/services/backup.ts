import fs from 'node:fs';
import path from 'node:path';
import { ECONOMY } from '../config.js';
import { DB, getMeta, setMeta } from '../db/database.js';
import { Clock, getManilaDateKey, systemClock } from '../time.js';
import { logger } from '../logger.js';

export interface BackupResult {
  ran: boolean;
  backupPath?: string;
  prunedFiles: string[];
}

export async function runSqliteBackup(
  db: DB,
  backupDir: string,
  fileName: string,
  retentionCount: number = ECONOMY.BACKUP_RETENTION_COUNT,
): Promise<{ backupPath: string; prunedFiles: string[] }> {
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, fileName);

  await db.backup(backupPath);

  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.startsWith('favor-tokens-') && f.endsWith('.db'))
    .sort();

  const prunedFiles: string[] = [];
  while (files.length > retentionCount) {
    const oldest = files.shift()!;
    const full = path.join(backupDir, oldest);
    fs.unlinkSync(full);
    prunedFiles.push(oldest);
  }

  return { backupPath, prunedFiles };
}

export async function maybeRunDailyBackup(
  db: DB,
  backupDir: string,
  clock: Clock = systemClock,
  retentionCount: number = ECONOMY.BACKUP_RETENTION_COUNT,
): Promise<BackupResult> {
  const todayManila = getManilaDateKey(clock.now());
  const lastDate = getMeta(db, 'last_backup_date');
  if (lastDate === todayManila) {
    return { ran: false, prunedFiles: [] };
  }

  const fileName = `favor-tokens-${todayManila}.db`;
  const { backupPath, prunedFiles } = await runSqliteBackup(db, backupDir, fileName, retentionCount);
  setMeta(db, 'last_backup_date', todayManila);
  logger.info('daily_backup_completed', { backupPath, prunedCount: prunedFiles.length });
  return { ran: true, backupPath, prunedFiles };
}
