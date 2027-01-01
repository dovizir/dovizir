/**
 * Goes through the confirmation panel of a maintainer action
 * (components/maintainer/controls/confirm.tsx): types what it asks for, or
 * holds the button for its two seconds. `page` may be a part of the page.
 */
export async function confirmAction(page) {
  await page.getByTestId("confirm-text").waitFor({ timeout: 60_000 });
  const word = page.getByTestId("confirm-word");
  if (await word.count()) {
    await word.fill((await word.locator("xpath=../span").innerText()).split(":").at(-1).trim());
    await page.getByTestId("confirm-typed").click();
  } else {
    await page.getByTestId("confirm-hold").click({ delay: 2_400 });
  }
}
