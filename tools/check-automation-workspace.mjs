// Uses the screenshot runner's isolated dashboard and Playwright installation.
import assert from 'node:assert/strict';

const statuses = ['running', 'failed', 'skipped', 'succeeded', 'stopped'];
const output = '[precondition]\n<img src=x onerror=alert(1)>\n[post-action]\n' + 'x'.repeat(12000);

async function assertFits(page) {
  const overflow = await page.locator('.automation-workspace').evaluate(root => {
    const nodes = [root, ...root.querySelectorAll('.bento-card, .timeline, .raw-output, .rich-output')];
    return nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className);
  });
  assert.deepEqual(overflow, [], `Overflow at ${page.viewportSize().width}px: ${overflow.join(', ')}`);
}

export async function checkAutomationWorkspace(browser, open, base, demo) {
  const definition = {
    ...demo, enabled: false, name: 'N'.repeat(120), maxRetries: 2, historyLimit: 60,
    actions: Array.from({ length: 6 }, () => ({ type: 'pi', prompt: 'p'.repeat(800), cwd: '/repo' }))
  };
  const runs = Array.from({ length: 55 }, (_, index) => {
    const startedAt = demo.updatedAt - index * 60;
    const run = { id: `sample-${index}`, automationId: demo.id, startedAt, finishedAt: startedAt + 1,
      result: output, status: statuses[1 + index % 4] };
    if (!index) Object.assign(run, { status: 'running', result: '', finishedAt: null });
    return run;
  });
  for (const [width, theme] of [[320, 'light'], [375, 'dark'], [390, 'light'], [430, 'dark'], [768, 'light'], [1440, 'dark']]) {
    const { context, page } = await open(browser, { width, height: 900, theme, mobile: width <= 430 });
    try {
      const api = `${base}/api/automations/${demo.id}`;
      const scenario = { ...definition };
      if (width === 375) scenario.preconditions = [];
      await page.route(api, route => route.fulfill({ json: scenario }));
      await page.route(api + '/runs', route => route.fulfill({ json: { runs } }));
      if (width === 1440) {
        // Model a paired client at desktop width, never send a mutation.
        await page.addInitScript(() => localStorage.setItem('piCompanionDeviceToken', 'demo-device'));
        await page.route(base + '/api/context', async route => {
          const response = await route.fetch();
          const data = await response.json();
          await route.fulfill({ response, json: { ...data, remote: true } });
        });
      }
      await page.route(api + '/runs/*', route => {
        const run = runs.find(item => route.request().url().endsWith('/' + item.id));
        return route.fulfill({ json: run });
      });
      await page.goto(`${base}/automations/${demo.id}`);
      await page.getByRole('button', { name: 'Stop run' }).waitFor();
      await page.getByText('Schedule paused', { exact: true }).waitFor();
      assert.equal(await page.locator('#definition-menu, #automation-editor').count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Resume schedule' }).count(), 0);
      assert.equal(await page.locator('.timeline li details').count(), 7 + scenario.preconditions.length);
      if (!scenario.preconditions.length) {
        await page.locator('.phase > summary').first().press('Enter');
        await page.getByText('No steps configured').waitFor();
      }
      assert.equal(await page.locator('#history .rows a').count(), 10);
      await page.locator('.phase').nth(1).locator('li summary').last().press('Enter');
      await page.locator('.phase').nth(1).locator('.branch summary').press('Enter');
      await page.getByText(/Retry only this failed action/).waitFor();
      await assertFits(page);
      await page.getByLabel('Run status').selectOption('failed');
      await page.waitForURL(/status=failed/);
      await page.getByRole('button', { name: 'Next page' }).click();
      await page.waitForURL(/page=2/);
      await page.reload();
      await page.locator('#history .rows a').first().click();
      await page.locator('.rich-output').first().waitFor();
      assert.equal(await page.locator('.rich-output img').count(), 0);
      await assertFits(page);
      await page.getByRole('button', { name: 'Raw', exact: true }).click();
      assert.equal(await page.locator('.raw-output').textContent(), output);
      await assertFits(page);
      await page.getByRole('link', { name: 'Back to history' }).click();
      await page.locator('#history a.selected').waitFor();
      assert.equal(await page.getByLabel('Run status').inputValue(), 'failed');
      assert.match(await page.locator('.automation-pagination').textContent(), /Page 2/);
      if (width === 768) {
        await page.route(api + '/runs', route => route.fulfill({ status: 500, json: { error: 'History offline' } }));
        await page.reload();
        await page.locator('#history [role="alert"]').waitFor();
        await page.locator('.timeline').waitFor();
        await page.route(api + '/runs', route => route.fulfill({ json: { runs: [] } }));
        await page.reload();
        await page.getByRole('heading', { name: 'No runs recorded' }).waitFor();
      }
    } finally { await context.close(); }
  }
}
