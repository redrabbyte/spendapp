import { ME, expect, seedGroup, seedGroupKey, signIn, test } from '../fixtures/api';

const GROUP = 'ffffffff-8888-4fff-8fff-ffffffffffff';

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
  await expect(page.getByPlaceholder('What was it?')).toBeVisible({ timeout: 15_000 });

  api.networkDown = true;
  await page.getByPlaceholder('What was it?').fill('Bread');
  await page.getByPlaceholder('0.00').first().fill('3.20');
  await page.getByRole('button', { name: /^(Save|Add)/ }).first().click();
  await expect(page.getByText('Bread')).toBeVisible();

  // Declined: nothing happens, and the change is still waiting to go up.
  const asked: string[] = [];
  page.once('dialog', (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain('1 change on this device has not been synced yet');
  await expect(page.getByText('Bread')).toBeVisible();
  expect(page.url()).not.toMatch(/\/login/);

  api.networkDown = false;
  await expect.poll(() => api.mutations.some((m) => m.type === 'expense.upsert'), { timeout: 20_000 }).toBe(true);

  // Synced now, so there is nothing to lose and nothing to ask.
  page.once('dialog', (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  await page.getByRole('button', { name: 'Log out' }).click();
  await page.waitForURL(/\/login/, { timeout: 15_000 });
  expect(asked).toHaveLength(1);
});

test('confirming logs out regardless', async ({ page, api }) => {
  seedGroup(api, GROUP, 'Flat', [{ userId: ME.id, displayName: ME.displayName, isPlaceholder: false, role: 'admin' }]);
  await seedGroupKey(api, GROUP);
  await signIn(page);
  await page.goto(`/g/${GROUP}`);
  await expect(page.getByPlaceholder('What was it?')).toBeVisible({ timeout: 15_000 });

  api.networkDown = true;
  await page.getByPlaceholder('What was it?').fill('Bread');
  await page.getByPlaceholder('0.00').first().fill('3.20');
  await page.getByRole('button', { name: /^(Save|Add)/ }).first().click();
  await expect(page.getByText('Bread')).toBeVisible();

  let asked = false;
  page.once('dialog', (d) => {
    asked = true;
    void d.accept();
  });
  await page.getByRole('button', { name: 'Log out' }).click();
  await page.waitForURL(/\/login/, { timeout: 20_000 });
  expect(asked).toBe(true);
});
