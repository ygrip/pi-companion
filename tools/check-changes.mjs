import assert from 'node:assert/strict';

const first = 'src/billing/invoice.ts';
const second = 'src/billing/invoice.test.ts';
const large = 'fixtures/' + 'billing-'.repeat(14) + 'large.txt';
const image = 'assets/logo.png';
const partial = 'fixtures/incomplete.txt';
const main = '/Users/demo/code/shop-api';
const sibling = '/Users/demo/code/other';
const entry = (path, attribution = 'session') => ({ path, untracked: false, attribution });

export function changesFixture(command, invoicePatch, updated) {
  const { requestId, staged, committed, scope } = command;
  const worktree = command.worktree ?? main;
  const worktrees = [
    { path: main, branch: 'feature/coupons', changedFiles: 7, stagedFiles: 1, unstagedFiles: 7 },
    { path: sibling, branch: 'other', changedFiles: 0, stagedFiles: 0, unstagedFiles: 0 }
  ];
  const response = {
    type: 'git.diff', requestId, staged, committed, scope, worktree, worktrees,
    branch: worktrees.find(tree => tree.path === worktree).branch,
    baseline: { ref: 'main', base: 'aa21814', ahead: 1, commits: [{ oid: '7d91aa9', subject: 'Prepare discounts' }] },
    files: [], diff: ''
  };
  if (worktree === sibling) return response;
  if (committed) return { ...response, files: [entry('billing.md')], diff: 'diff --git a/billing.md b/billing.md\n@@ -0,0 +1 @@\n+Coupons\n' };
  if (staged) return { ...response, files: [entry(first)], diff: `diff --git a/${first} b/${first}\n@@ -1 +1 @@\n-// totals\n+// totals after discounts\n` };
  const files = [entry(first), entry(second)];
  if (scope === 'session') return { ...response, files, diff: invoicePatch };
  files.push(entry(image, 'unknown'), entry(large, 'unknown'), entry(partial, 'unknown'),
    { ...entry('.env', 'unknown'), untracked: true, omitted: 'blocked' }, { ...entry('notes.txt', 'unknown'), untracked: true });
  const notes = files.at(-1);
  let preview = '';
  if (command.reveal === notes.path) preview = 'diff --git a/notes.txt b/notes.txt\n@@ -0,0 +1 @@\n+Demo preview\n';
  else notes.omitted = 'confirm';
  const diff = invoicePatch + preview + `diff --git a/${image} b/${image}\nBinary files a/${image} and b/${image} differ\n` +
    `diff --git a/${large} b/${large}\n@@ -0,0 +1,1200 @@\n` + '+<img src=x> Long generated line\n'.repeat(1200) +
    `diff --git a/${partial} b/${partial}\n@@ -0,0 +1,3 @@\n+partial\n`;
  const warnings = ['Some file previews are unavailable.'];
  if (updated) warnings.push('Fixture updated after tool completion.');
  return { ...response, files, diff, warnings };
}

export async function checkChanges(page, shot, mobile, bridge) {
  await page.locator('summary[aria-label="Session options"]').click();
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  const review = page.getByRole('region', { name: 'Worktree review' });
  // The accessible name holds the full path; the row itself shows the name and folder apart.
  const file = path => review.locator(`[data-file][title="${path}"]`);
  const patch = path => review.getByRole('region', { name: `Patch for ${path}`, exact: true });
  await file(second).waitFor();
  assert.equal(await file(first).count(), 2);
  assert.match(await file(image).innerText(), /Binary/);
  assert.match(await file(partial).innerText(), /Truncated/);
  assert.match(await file('.env').innerText(), /Blocked/);
  if (mobile) {
    await shot(page, 'changes');
    await file(second).click();
    await patch(second).waitFor();
    await shot(page, 'changes-detail');
    await review.getByRole('button', { name: /Back to files/ }).click();
    assert.ok(await file(second).evaluate(el => el === document.activeElement));
    for (const width of [320, 430, 768]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.setViewportSize({ width: 390, height: 844 });
    return;
  }
  await patch(first).waitFor();
  await shot(page, 'changes-desktop');
  await file(first).first().press('ArrowDown');
  await patch(second).waitFor();
  await file(large).click();
  await patch(large).getByRole('button', { name: /Show more/ }).click();
  assert.equal(await patch(large).locator('img').count(), 0);
  await patch(large).evaluate(el => { el.scrollTop = 900; });
  await review.getByRole('button', { name: 'Refresh changes' }).click();
  await review.getByText(/Updated \d/).waitFor();
  assert.equal(await patch(large).evaluate(el => el.scrollTop), 900);
  bridge.updated = true;
  bridge.send({ type: 'event', event: 'tool.end', payload: { toolName: 'edit', toolCallId: 'fixture-update', result: 'File updated' } });
  await review.getByText('Fixture updated after tool completion.').waitFor({ timeout: 5000 });
  assert.equal(await patch(large).evaluate(el => el.scrollTop), 900);
  bridge.updated = false;
  await file('.env').click();
  assert.equal(await patch('.env').getByRole('button').count(), 0);
  await file('notes.txt').click();
  page.once('dialog', dialog => dialog.accept());
  await patch('notes.txt').getByRole('button', { name: /Reveal this file/ }).click();
  await patch('notes.txt').getByText('+Demo preview').waitFor();
  await review.getByRole('searchbox').fill('invoice.test');
  assert.equal(await review.locator('[data-file]').count(), 1);
  await review.getByRole('searchbox').fill('');
  await review.getByRole('button', { name: 'Committed', exact: false }).click();
  await patch('billing.md').waitFor();
  await review.getByRole('button', { name: 'By Pi' }).click();
  await patch(second).or(patch(first)).first().waitFor();
  await review.getByLabel('Worktree', { exact: true }).selectOption(sibling);
  await review.getByText(/No uncommitted changes in files Pi edited/).waitFor();
  assert.equal(await review.getByRole('button', { name: 'By Pi' }).getAttribute('aria-pressed'), 'true');
}
