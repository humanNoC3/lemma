// Renders public/icons/*.png from the SVG design. Run: node scripts/make-icons.mjs
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const svg = readFileSync(new URL('../public/icons/icon.svg', import.meta.url), 'utf8');
const maskable = svg.replace(/rx="112"/g, 'rx="0"').replace('x="166" y="166" width="180" height="180"', 'x="181" y="181" width="150" height="150"');
const browser = await chromium.launch();
const page = await browser.newPage();
async function render(markup, size, out) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${markup.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.locator('svg').screenshot({ path: new URL(`../public/icons/${out}`, import.meta.url).pathname, omitBackground: true });
}
await render(svg, 192, 'icon-192.png');
await render(svg, 512, 'icon-512.png');
await render(maskable, 512, 'icon-maskable-512.png');
await render(maskable, 180, 'apple-touch-icon.png');
await browser.close();
