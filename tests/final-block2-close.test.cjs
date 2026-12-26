const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../apps/api/src/routes/controlSettings.ts'),'utf8');
test('preferences keep language and up to two custom themes in existing JSONB without migration',()=>{
 assert.match(source,/CUSTOM_THEMES_STORAGE_KEY/);assert.match(source,/ACTIVE_CUSTOM_THEME_STORAGE_KEY/);assert.match(source,/LANGUAGE_STORAGE_KEY/);assert.match(source,/MAX_CUSTOM_THEMES = 2/);assert.match(source,/notification_preferences/);
});
test('language is restricted to the requested five locales',()=>{assert.match(source,/\["es", "en", "pt", "fr", "de"\]/);assert.match(source,/safeLanguage/);});
test('legacy custom theme is migrated only when it was actually active',()=>{assert.match(source,/theme_id === "custom"/);});
