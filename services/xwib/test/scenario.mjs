import { expect } from "@playwright/test";

export async function explore({ page, button, snap, i }) {
  await button("Enter room 002").click();
  await expect(button("Return")).toBeVisible();
  if (!i) {
    await page.reload();
    await button("Resume visit").click();
  }
  const guest = page.locator("[data-guest]");
  await expect(guest).toBeVisible();
  const initial = await guest.getAttribute("transform");
  if (i) await button("Move right").tap();
  else await page.keyboard.press("ArrowRight");
  await expect(guest).not.toHaveAttribute("transform", initial);
  await snap("room");
  await button("Exit arch").click();
  await button("Stay here").click();
  if (i) {
    // Recover an active visit on a browser that cannot grant a Web Lock.
    await page.evaluate(() =>
      sessionStorage.setItem("disable-locks-once", "yes"),
    );
    await page.addInitScript(() => {
      if (sessionStorage.getItem("disable-locks-once") === "yes") {
        sessionStorage.removeItem("disable-locks-once");
        Object.defineProperty(navigator, "locks", { value: undefined });
      }
    });
    await page.reload();
    await expect(button("Return")).toBeVisible();
    await expect(button("Resume visit")).toHaveCount(0);
    await expect(button("Move right")).toHaveCount(0);
  }
  await button("Return").click();
  await expect(button("Return to world")).toBeVisible();
  await snap("return");
}
