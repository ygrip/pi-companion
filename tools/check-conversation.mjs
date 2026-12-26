import assert from 'node:assert/strict';

const sizes = [[320, 640], [360, 740], [390, 844], [430, 932], [768, 1024], [844, 390], [1280, 800], [1440, 960]];
const draft = 'Keep this draft while reviewing changes';

function history() {
  const events = [['agent.start', {}]];
  for (let i = 0; i < 110; i++) {
    events.push(['assistant.delta', { kind: 'text', delta: `Update ${i}: checking the invoice total.` }]);
    events.push(['tool.start', { toolName: 'read', toolCallId: `read-${i}`, args: 'invoice.ts' }]);
    events.push(['tool.end', { toolName: 'read', toolCallId: `read-${i}`, result: 'OK' }]);
  }
  const long = 'abcdefghij'.repeat(150);
  events.push(['assistant.delta', { kind: 'text', delta: `${long}\n\n| Path | Value |\n|---|---|\n| src | ${long} |\n\n\`\`\`txt\n${long}\n\`\`\`` }]);
  return events;
}

async function layout(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const problems = await page.evaluate(() => {
    const errors = [];
    for (const element of document.querySelectorAll('html, .workspace, .conversation, .feed, .composer, .composer .bar')) {
      if (element.scrollWidth > element.clientWidth + 1) errors.push(`Overflow: ${element.className}`);
    }
    const send = document.querySelector('.composer .send');
    const rect = send.getBoundingClientRect();
    if (rect.width < 44 || rect.height < 44 || rect.right > innerWidth || rect.bottom > innerHeight) errors.push('Send size or bounds');
    if (!send.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) errors.push('Send covered');
    return errors;
  });
  assert.deepEqual(problems, [], JSON.stringify(page.viewportSize()));
}

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Pictures of one turn open together, and background work reads as output and reports. */
export async function checkImagesAndWork(browser, open, bridge, base, session) {
  const work = {
    shells: [{ id: 's1', name: 'unit tests', state: 'exited', exitCode: 1, output: '\u001b[31mFAIL\u001b[0m cart.test.ts' }],
    agents: [{ id: 'a1', name: 'reviewer', state: 'idle', output: '## [0] reviewer (reviewer) — idle\n- took 4s\n\n**Fixed** the total.' }]
  };
  const demo = await bridge({ ...session, id: 'demo-images', backgroundWork: work }, [['user.message', { title: 'You', text: 'Compare these' }]]);
  for (const id of ['one', 'two', 'three']) {
    demo.send({ type: 'event', event: 'tool.start', payload: { toolName: 'browser.screenshot', toolCallId: id } });
    demo.send({ type: 'tool.images', toolCallId: id, images: [{ name: `${id}.png`, mime: 'image/png', data: pixel }] });
    demo.send({ type: 'event', event: 'tool.end', payload: { toolName: 'browser.screenshot', toolCallId: id, result: 'OK' } });
  }
  const { page, context } = await open(browser, { width: 390, height: 844, theme: 'light' });
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(base + '/sessions/demo-images');
    await page.getByRole('group', { name: '3 images' }).locator('img').nth(2).waitFor();
    const opener = page.getByRole('button', { name: 'Preview two.png' });
    await opener.click();
    const viewer = page.getByRole('dialog', { name: 'Image preview' });
    await viewer.getByText('2 of 3').waitFor();
    await page.keyboard.press('ArrowRight');
    await viewer.getByText('3 of 3').waitFor();
    await viewer.getByRole('button', { name: 'Image 1: one.png' }).click();
    await viewer.getByText('1 of 3').waitFor();
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });
    assert.ok(await opener.evaluate(node => node === document.activeElement), 'closing returns to the picture');
    await page.locator('summary[aria-label="Session options"]').click();
    await page.getByRole('button', { name: /Background work/ }).click();
    await page.getByRole('button', { name: 'Finished 2' }).click();
    await page.getByRole('button', { name: /unit tests/ }).click();
    assert.equal(await page.getByRole('region', { name: 'Shell output' }).innerText(), 'FAIL cart.test.ts');
    await page.getByText('Failed · exit 1').last().waitFor();
    await page.getByRole('button', { name: 'Back to background work' }).click();
    await page.getByRole('button', { name: /reviewer/ }).click();
    await page.locator('.report strong').getByText('Fixed').waitFor();
  } finally { await context.close(); }
  demo.ws.close();
}

async function panels(page, split) {
  const feed = page.locator('.feed');
  const prompt = page.locator('#prompt');
  await feed.evaluate(node => node.scrollTop = 450);
  await page.getByRole('button', { name: 'Jump to latest' }).waitFor();
  for (const name of ['Shared files', 'Review changes']) {
    const trigger = page.locator('summary[aria-label="Session options"]');
    const before = await feed.evaluate(node => node.scrollTop);
    await trigger.press('Enter');
    await page.getByRole('button', { name, exact: true }).click();
    await page.locator('#inspector').waitFor();
    assert.equal(await page.locator('.conversation').evaluate(node => node.inert), !split);
    await page.keyboard.press('Escape');
    await page.locator('#inspector').waitFor({ state: 'detached' });
    assert.ok(await trigger.evaluate(node => node === document.activeElement));
    assert.ok(Math.abs(await feed.evaluate(node => node.scrollTop) - before) < 3);
    assert.equal(await prompt.inputValue(), draft);
    assert.equal(await page.getByRole('button', { name: 'Remove attachment: draft.txt' }).count(), 1);
  }
  await page.locator('summary[aria-label="Session options"]').click();
  await page.getByRole('button', { name: /Tasks/ }).click();
  await page.getByRole('dialog', { name: 'Tracked tasks' }).press('Escape');
  await page.locator('summary[aria-label="Session options"]').click();
  await page.getByTitle('Change model and thinking effort').click();
  await page.getByRole('dialog', { name: 'Change model' }).press('Escape');
  assert.equal(await prompt.inputValue(), draft);
}

export async function checkConversation(browser, open, bridge, base, session) {
  const demo = await bridge({ ...session, id: 'demo-chat', commands: [...session.commands, { name: 'model', source: 'native' }] }, history());
  for (const theme of ['light', 'dark']) {
    const { page, context } = await open(browser, { width: 1440, height: 960, theme });
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(base + '/sessions/demo-chat');
      await page.locator('.feed table').waitFor();
      assert.ok(await page.locator('.feed .assistant').count() > 100);
      await page.locator('#prompt').fill(draft);
      await page.locator('#file-input').setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('demo') });
      await page.locator('.composer li').filter({ hasText: 'Ready' }).waitFor();
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        await layout(page);
        if (width === 320 || width === 1440) await panels(page, width === 1440);
      }
      const marker = `stream-${theme}`;
      demo.send({ type: 'event', event: 'assistant.delta', payload: { kind: 'text', delta: `\n\n${marker}` } });
      await page.getByText(marker, { exact: true }).waitFor();
      assert.ok(await page.locator('.feed').evaluate(node => node.scrollTop < node.scrollHeight - node.clientHeight - 100));
      await page.getByRole('button', { name: 'Jump to latest' }).click();
      await page.waitForFunction(() => {
        const node = document.querySelector('.feed');
        return node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
      });
      // A 200% browser zoom halves the CSS viewport. Simulate a keyboard by shrinking the focused viewport.
      await page.setViewportSize({ width: 720, height: 480 });
      await layout(page);
      await page.locator('#prompt').focus();
      await page.setViewportSize({ width: 390, height: 340 });
      await layout(page);
    } finally { await context.close(); }
  }
  demo.ws.close();
}
