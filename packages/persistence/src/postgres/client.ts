import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { schema } from './schema.js';

export type ArbiterDatabase = NodePgDatabase<typeof schema>;

export interface PostgresClientHandle {
  pool: Pool;
  db: ArbiterDatabase;
  close(): Promise<void>;
}

export function createPostgresClient(connectionString: string): PostgresClientHandle {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  const db = drizzle(pool, { schema });
  return {
    pool,
    db,
    async close() {
      await pool.end();
    },
  };
}

export async function applyInitialSchemaMigration(pool: Pool): Promise<void> {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const migrationPath = resolve(currentDir, '../../migrations/0001_initial_schema.sql');
  const sqlText = await readFile(migrationPath, 'utf8');
  await pool.query(sqlText);
}
