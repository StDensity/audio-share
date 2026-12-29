import { test, expect } from "@playwright/test";
import { repo } from "../repo.mjs";

test("the homepage and installation guide use the same repository", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: "GitHub repository" })).toHaveAttribute("href", repo);
  await expect(page.getByRole("link", { name: "License", exact: true })).toHaveAttribute("href", repo + "/blob/main/LICENSE");
  await page.goto("/docs/installation/");
  await expect(page.locator("main")).toContainText("git clone " + repo + ".git remote-audio");
  await expect(page.locator("main")).toContainText("docker compose up -d");
  await expect(page.locator("main")).not.toContainText("--access tailscale");
  await expect(page.locator("main")).toContainText("Server URL");
  await expect(page.locator("main")).toContainText("docker compose exec control cat /var/lib/audiocontrol/control-token");
  for (const guide of ["installation", "android"]) {
    await page.goto("/docs/" + guide + "/");
    const releases = page.getByRole("link", { name: "GitHub Releases" });
    await expect(releases.first()).toBeVisible();
    for (const link of await releases.all()) {
      await expect(link).toHaveAttribute("href", repo + "/releases");
    }
  }
});

test("UI SDK exposes named links in development", async ({ page }) => {
  await page.goto("http://127.0.0.1:4390/");
  await page.waitForFunction(() => window.agent, null, { timeout: 8000 });
  const labels = await page.evaluate(() =>
    window.agent.snapshot().map((item) => item.label),
  );
  expect(labels).toEqual(
    expect.arrayContaining(["Docs", "Get started", "License"]),
  );
});

test("keyboard access and responsive navigation", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => customElements.whenDefined("ui-tooltip"));
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    expect(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
    ).toBe(true);
  }
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Docs", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  const github = page.getByRole("link", { name: "GitHub repository" });
  await expect(github).toBeFocused();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toBeHidden();
  await expect(github).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/docs\/installation\/$/);
});

test("search the built guides", async ({ page }) => {
  await page.goto("/docs/");
  await page
    .getByRole("button", { name: /Search/ })
    .first()
    .click();
  await page.locator("dialog input").first().fill("Marketplace");
  await expect(
    page.locator('dialog a[href*="/docs/marketplace/"]').first(),
  ).toBeVisible();
});

test("static navigation works without scripts", async ({ browser }) => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto("http://127.0.0.1:4391/");
  await page.getByRole("link", { name: "Docs", exact: true }).click();
  await page.locator('main a[href="/docs/installation/"]').first().click();
  await expect(page.locator("h1")).toHaveText(
    "Quick start",
  );
});

test("every published guide is reachable and internal links resolve", async ({
  page,
  request,
}) => {
  await page.goto("/docs/");
  const guides = await page
    .locator("main a[href^='/docs/']")
    .evaluateAll((links) => [...new Set(links.map((a) => a.pathname))]);
  expect(guides).toHaveLength(6);
  expect(guides).not.toContain("/docs/self-hosting/");
  const targets = new Set();
  for (const guide of guides) {
    await page.goto(guide);
    await expect(page.locator("h1")).toBeVisible();
    for (const path of await page
      .locator("main a[href^='/']")
      .evaluateAll((links) => links.map((a) => a.pathname)))
      targets.add(path);
  }
  for (const path of targets)
    expect((await request.get(path)).ok(), path).toBe(true);
});
