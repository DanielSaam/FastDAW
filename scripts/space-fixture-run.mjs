// Startet scripts/space-fixture.ts (gebündelt nach /tmp/space-fixture.js) in Chromium und schreibt
// die Referenz nach src-tauri/tests/fixtures/space.json. Siehe Kopf von space-fixture.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage();
await page.addScriptTag({ content: readFileSync('/tmp/space-fixture.js', 'utf8') });
const data = await page.evaluate(() => window.fixture());
writeFileSync('src-tauri/tests/fixtures/space.json', JSON.stringify(data));
await browser.close();
console.log('space.json geschrieben');
