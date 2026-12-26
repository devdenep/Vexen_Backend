import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({path:["apps/api/.env",".env"],quiet:true});
const apply = process.argv.includes('--apply');
const confirmAt = process.argv.indexOf('--confirm');
const confirmation = confirmAt >= 0 ? process.argv[confirmAt + 1] : '';
const schema = String(process.env.DATABASE_SCHEMA || 'vexen').trim().toLowerCase();
if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) throw new Error('DATABASE_SCHEMA inválido.');
const sqlFile = path.resolve('migrations/20261002_social_integrations.sql');
const raw = fs.readFileSync(sqlFile, 'utf8');
const quoted = `"${schema.replaceAll('"','""')}"`;
const sql = raw.replaceAll('__SCHEMA__', quoted);
if (!apply) {
  console.log('[DRY-RUN] Migración social preparada para schema:', schema);
  console.log('[DRY-RUN] No se ha conectado a PostgreSQL ni se ha escrito nada.');
  console.log('[DRY-RUN] Para aplicar explícitamente: node scripts/apply-social-schema.mjs --apply --confirm SOCIAL_SCHEMA');
  process.exit(0);
}
if (confirmation !== 'SOCIAL_SCHEMA') throw new Error('Confirmación requerida: --confirm SOCIAL_SCHEMA');
const databaseUrl = String(process.env.DATABASE_URL || '').trim();
if (!databaseUrl) throw new Error('DATABASE_URL no está configurado.');
const ssl = String(process.env.DATABASE_SSL || 'true').toLowerCase() !== 'false';
const client = new pg.Client({ connectionString: databaseUrl, ssl: ssl ? { rejectUnauthorized: false } : undefined });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query(sql);
  await client.query('COMMIT');
  console.log('Migración social aplicada en', schema);
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  await client.end();
}
