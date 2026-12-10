// Startet scripts/color-fixture.ts (gebündelt nach /tmp/color-fixture.js) in Chromium und schreibt
// die Referenz nach src-tauri/tests/fixtures/color.json. Siehe Kopf von color-fixture.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage();
await page.addScriptTag({ content: readFileSync('/tmp/color-fixture.js', 'utf8') });
const data = await page.evaluate(() => window.fixture());
writeFileSync('src-tauri/tests/fixtures/color.json', JSON.stringify(data));
await browser.close();
console.log('color.json geschrieben');
