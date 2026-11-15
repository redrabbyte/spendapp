import type { Page } from '@playwright/test';
import { ME, expect, seedGroup, seedGroupKey, signIn, test } from '../fixtures/api';

const GROUP = 'ffffffff-8888-4fff-8fff-ffffffffffff';

/**
 * Answer the logout question with `answer`, and record it. Every dialog is
 * handled, not just the first: the app can also ask whether to reload for a
 * new version, and a dialog nobody answers keeps the page from ever closing.
 */
function answerLogout(page: Page, answer: () => boolean): string[] {
  const asked: string[] = [];
  page.on('dialog', (d) => {
    if (!d.message().includes('not been synced')) return void d.dismiss();
    asked.push(d.message());
    void (answer() ? d.accept() : d.dismiss());
  });
  return asked;
}

/**
 * Logging out wipes the device, and the outbox goes with it — the only copy of
 * anything written offline that has not reached the server. That used to
 * happen without a word, so it asks first now, and only when there is
 * something to lose.
 */

test('logging out with changes not yet synced asks first, and staying keeps them', async ({ page, api }) => {
  seedGroup(api, GROUP, 'Flat', [{ userId: ME.id, displayName: ME.displayName, isPlaceholder: false, role: 'admin' }]);
  await seedGroupKey(api, GROUP);
  await signIn(page);
  await page.goto(`/g/${GROUP}`);
  // The name is sealed, so it showing means the key has arrived — without
  // which the expense below cannot be sealed, offline or not.
  await expect(page.getByText('Flat').first()).toBeVisible({ timeout: 15_000 });

  api.networkDown = true;
  await page.getByPlaceholder('What was it?').fill('Bread');
  await page.getByPlaceholder('0.00').first().fill('3.20');
  await page.getByRole('button', { name: /^(Save|Add)/ }).first().click();
  await expect(page.getByText('Bread')).toBeVisible();

  // Declined: nothing happens, and the change is still waiting to go up.
  const asked = answerLogout(page, () => false);
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain('1 change on this device has not been synced yet');
  await expect(page.getByText('Bread')).toBeVisible();
  expect(page.url()).not.toMatch(/\/login/);

  api.networkDown = false;
  await expect.poll(() => api.mutations.some((m) => m.type === 'expense.upsert'), { timeout: 20_000 }).toBe(true);

  // Synced now, so there is nothing to lose and nothing to ask.
  await page.getByRole('button', { name: 'Log out' }).click();
  await page.waitForURL(/\/login/, { timeout: 15_000 });
  // Settled, not merely navigated: closing the page mid-way through the
  // post-logout load is what hung teardown.
  await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
  expect(asked).toHaveLength(1);
});

test('confirming logs out regardless', async ({ page, api }) => {
  seedGroup(api, GROUP, 'Flat', [{ userId: ME.id, displayName: ME.displayName, isPlaceholder: false, role: 'admin' }]);
  await seedGroupKey(api, GROUP);
  await signIn(page);
  await page.goto(`/g/${GROUP}`);
  // The name is sealed, so it showing means the key has arrived — without
  // which the expense below cannot be sealed, offline or not.
  await expect(page.getByText('Flat').first()).toBeVisible({ timeout: 15_000 });

  api.networkDown = true;
  await page.getByPlaceholder('What was it?').fill('Bread');
  await page.getByPlaceholder('0.00').first().fill('3.20');
  await page.getByRole('button', { name: /^(Save|Add)/ }).first().click();
  await expect(page.getByText('Bread')).toBeVisible();

  const asked = answerLogout(page, () => true);
  await page.getByRole('button', { name: 'Log out' }).click();
  await page.waitForURL(/\/login/, { timeout: 20_000 });
  // Settled, not merely navigated: closing the page mid-way through the
  // post-logout load is what hung teardown.
  await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
  expect(asked).toHaveLength(1);
});
