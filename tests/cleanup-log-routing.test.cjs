const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const api = read('apps/api/src/routes/cleanup.ts');
const audit = read('apps/bot/src/modules/auditLogDiscord.ts');
const worker = read('apps/bot/src/modules/cleanupActions.ts');
const desktopRoot = path.resolve(root, '..', 'VEXEN_CONTROL');
const view = fs.readFileSync(path.join(desktopRoot, 'apps/desktop/src/renderer/views/CleanupView.tsx'), 'utf8');
const service = fs.readFileSync(path.join(desktopRoot, 'apps/desktop/src/renderer/services/cleanupApi.ts'), 'utf8');

function includesAll(source, values) {
  for (const value of values) assert.ok(source.includes(value), `Falta: ${value}`);
}

test('cleanup exposes scoped log configuration without a new schema', () => {
  includesAll(api, [
    '/api/cleanup/log-config',
    'cleanup.configure',
    "channel_type = 'cleanup_logs'",
    "channel_type IN ('cleanup_logs', 'logs')",
    'cleanupLogFallbackToGeneral',
    'cleanup_log_config_updated'
  ]);
  assert.equal(/CREATE TABLE/i.test(api), false);
});

test('cleanup log destination only accepts synced text/announcement channels', () => {
  assert.match(api, /channel_type IN \(0, 5\)/);
  assert.match(api, /INVALID_CLEANUP_LOG_CHANNEL/);
});

test('cleanup routing prefers dedicated channel and can fall back to general logs', () => {
  includesAll(audit, [
    "linked.get('cleanup_logs')",
    "linked.get('logs')",
    'cleanupFallbackToGeneral',
    "record.action.startsWith('cleanup_')",
    'cleanupChannel = generalChannel'
  ]);
});

test('audit and cleanup workers support all connected licensed guilds when mainGuildId is null', () => {
  for (const source of [audit, worker]) {
    includesAll(source, [
      '...client.guilds.cache.keys()',
      'hasActiveGuildLicense(guildId)'
    ]);
  }
  assert.equal(worker.includes('!options.mainGuildId'), false);
});

test('desktop provides real channel picker, fallback and effective destination', () => {
  includesAll(view, [
    'DiscordChannelSelector',
    'Logs de Limpieza',
    'Usar canal general como respaldo',
    'DESTINO ACTUAL',
    'saveCleanupLogConfig'
  ]);
  includesAll(service, [
    'fetchCleanupLogConfig',
    'saveCleanupLogConfig',
    '/api/cleanup/log-config'
  ]);
});

test('cleanup selector permits channel creation through the shared selector component', () => {
  assert.match(view, /<DiscordChannelSelector[\s\S]*allowedTypes=\{\[0, 5\]\}/);
});
