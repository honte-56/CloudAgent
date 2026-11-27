import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';

/** Gives database repository tests a fresh schema and restores the connection path after each case. */
export async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'cloudcli-db-'));
  const databasePath = path.join(directory, 'auth.db');

  try {
    closeConnection();
    // An existing file also prevents legacy database import when a test runs directly.
    await writeFile(databasePath, '');
    process.env.DATABASE_PATH = databasePath;
    await initializeDatabase();
    await runTest();
  } finally {
    closeConnection();
    if (previousPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousPath;
    }
    await rm(directory, { recursive: true, force: true });
  }
}
