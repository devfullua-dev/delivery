import { expect, test } from "@playwright/test";

/** Regression #7: the kitchen sound setting survives a reload (autoplay allowed for this file). */
test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

test("#7 kitchen sound stays enabled after a reload", async ({ browser }) => {
  const ctx = await browser.newContext();
  expect((await ctx.request.post("/api/auth/login", { data: { userId: 502 } })).ok()).toBeTruthy();
  const page = await ctx.newPage();
  await page.goto("/kitchen");
  await page.getByTestId("sound-on").click();
  await expect(page.getByTestId("sound-state")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("sound-state")).toBeVisible();
  await expect(page.getByTestId("sound-on")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("kitchen-sound"))).toBe("on");
  await page.getByTestId("sound-state").click(); // turn off
  await page.reload();
  await expect(page.getByTestId("sound-on")).toBeVisible();
});
