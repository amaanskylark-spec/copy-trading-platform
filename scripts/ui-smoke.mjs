/**
 * Headless-browser smoke test of the web UI against a running API + worker + web server with the demo seed.
 *   npm i -D playwright && npx playwright install chromium
 *   WEB_URL=http://127.0.0.1:5173 SHOTS=/tmp/ui-shots node scripts/ui-smoke.mjs
 * Creates a paper configuration, activates it, places a paper master order and checks two FILLED child tasks.
 * PAPER ONLY — never point this at a server with LIVE_TRADING_ALLOWED=true.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
const BASE = process.env.WEB_URL ?? 'http://127.0.0.1:5173';
const SHOTS = process.env.SHOTS ?? '/tmp/ui-shots';
mkdirSync(SHOTS, { recursive: true });
const errors = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
const step = async (name, fn) => {
  try { await fn(); console.log('OK  ', name); }
  catch (e) { console.log('FAIL', name, '-', e.message.split('\n')[0]); process.exitCode = 1; await page.screenshot({ path: `${SHOTS}/fail-${name.replace(/\W+/g, '_')}.png` }); }
};
const name = `UI Test ${Date.now() % 100000}`;

await step('login', async () => {
  await page.goto(BASE);
  await page.getByLabel('Email').fill('demo@example.com');
  await page.getByLabel('Password').fill('DemoPass#2026');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor({ timeout: 10000 });
  await page.getByText('Worker running').waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/01-dashboard.png`, fullPage: true });
});

await step('session survives reload (refresh cookie)', async () => {
  await page.reload();
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor({ timeout: 10000 });
});

for (const [path, heading] of [['/groups', 'Groups'], ['/accounts', 'Broker accounts'], ['/activity', 'Orders & copy log'], ['/risk', 'Risk controls'], ['/alerts', 'Alerts & audit log'], ['/simulator', 'Paper simulator']]) {
  await step(`page ${path}`, async () => {
    await page.goto(BASE + path);
    await page.getByRole('heading', { name: heading, exact: true }).waitFor({ timeout: 10000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${SHOTS}/page${path.replace('/', '-')}.png`, fullPage: true });
  });
}

await step('create configuration (manual)', async () => {
  await page.goto(BASE + '/configurations');
  await page.getByRole('button', { name: 'New configuration' }).click();
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Create (paused)' }).click();
  await page.getByText('Paused — not copying').waitFor({ timeout: 10000 });
});

await step('select 2 accounts for manual selection', async () => {
  const panel = page.locator('section', { has: page.getByRole('heading', { name: /Manual account selection/ }) });
  await panel.getByText('Child A (Paper)').click();
  await panel.getByText('Child B (Paper)').click();
  await panel.getByRole('button', { name: 'Save selection' }).click();
  await page.getByText('Selection saved.').waitFor({ timeout: 10000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/02-config-detail.png`, fullPage: true });
});

await step('mode switch dialog shows preview, cancel keeps server mode', async () => {
  await page.getByRole('radio', { name: /Automate — all enabled accounts/ }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('will receive copies').waitFor({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/03-mode-dialog.png` });
  await dlg.getByRole('button', { name: 'Keep current mode' }).click();
  const checked = await page.getByRole('radio', { name: /Manual account selection/ }).getAttribute('aria-checked');
  if (checked !== 'true') throw new Error('server mode not preserved after cancel');
});

await step('sample order quantity preview', async () => {
  await page.getByText('Calculate quantities for a sample master order').click();
  await page.getByRole('button', { name: 'Calculate' }).click();
  await page.getByText('Qty for sample', { exact: true }).waitFor({ timeout: 10000 });
});

await step('activate (paper)', async () => {
  await page.getByRole('button', { name: 'Activate…' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('will receive copies').waitFor({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/04-activate-dialog.png` });
  await dlg.getByRole('button', { name: 'Start paper copying' }).click();
  await page.getByText('Active — paper orders').waitFor({ timeout: 10000 });
});

await step('LIVE option requires password + phrase (button disabled)', async () => {
  // Pause, then open activate and choose LIVE: the submit must stay disabled without password/phrase.
  await page.getByRole('button', { name: 'Pause copying' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Pause copying' }).click();
  await page.getByText('Paused — not copying').waitFor({ timeout: 10000 });
  await page.getByRole('button', { name: 'Activate…' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByText('LIVE (real orders)').click();
  await dlg.getByText('Real money').waitFor();
  await page.screenshot({ path: `${SHOTS}/05-live-dialog.png` });
  if (!(await dlg.getByRole('button', { name: 'Enable LIVE copying' }).isDisabled())) throw new Error('LIVE submit enabled without password');
  await dlg.getByText('Paper (simulated)').click();
  await dlg.getByText('will receive copies').waitFor({ timeout: 10000 });
  await dlg.getByRole('button', { name: 'Start paper copying' }).click();
  await page.getByText('Active — paper orders').waitFor({ timeout: 10000 });
});

await step('simulate master order → children copied', async () => {
  await page.goto(BASE + '/simulator');
  await page.getByRole('button', { name: /Place paper master BUY/ }).click();
  await page.getByText(/Master order .* placed/).waitFor({ timeout: 10000 });
  await page.goto(BASE + '/activity');
  // Wait for this configuration's tasks to reach FILLED (worker + paper auto-fill).
  await page.getByLabel('Configuration').selectOption({ label: name });
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length >= 2 && [...document.querySelectorAll('tbody tr')].filter((r) => r.textContent.includes('Filled')).length >= 2, null, { timeout: 25000 });
  await page.screenshot({ path: `${SHOTS}/06-activity.png`, fullPage: true });
});

await step('task detail drawer with transitions', async () => {
  await page.locator('tbody tr').first().click();
  await page.getByText('State history', { exact: true }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/07-task-drawer.png` });
  await page.keyboard.press('Escape');
});

await step('cleanup: pause config', async () => {
  await page.goto(BASE + '/configurations');
  await page.getByText(name).click();
  await page.getByRole('button', { name: 'Pause copying' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Pause copying' }).click();
  await page.getByText('Paused — not copying').waitFor({ timeout: 10000 });
});

await step('mobile layout', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BASE + '/');
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}/08-mobile.png` });
});

console.log('\nBrowser errors:', errors.length ? '\n' + errors.join('\n') : 'none');
await browser.close();
const failed = process.exitCode;
if (failed) process.exit(1);
