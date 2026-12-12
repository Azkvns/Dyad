import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

async function screenshot(page: Page, name: string, mask: Locator[] = []) {
  const directory = process.env.DYAD_E2E_SCREENSHOTS;
  if (directory) await page.screenshot({ path: join(directory, name + ".png"), mask, maskColor: "#344152" });
}

test("register, recover access and sign in with the new password", async ({ page }) => {
  const username = `student_${randomBytes(4).toString("hex")}`;
  const originalPassword = "synthetic-password1";
  const newPassword = "synthetic-password2";
  await page.goto("/register");
  await page.getByLabel("Логин", { exact: true }).fill(username);
  await page.getByLabel("Пароль", { exact: true }).fill(originalPassword);
  await page.getByRole("button", { name: "Зарегистрироваться" }).click();
  const issued = page.getByRole("textbox", { name: "Код восстановления", exact: true });
  await expect(issued).toBeVisible();
  const code = await issued.inputValue();
  expect(/^[A-Za-z0-9_-]{22}$/.test(code)).toBe(true);
  await screenshot(page, "registration-code", [issued]);
  await page.getByRole("button", { name: "Перейти к диалогам" }).click();
  await expect(page.getByRole("heading", { name: "Сообщения" })).toBeVisible();

  await page.goto("/login");
  await screenshot(page, "login");
  await page.getByRole("link", { name: "Забыли пароль?" }).click();
  await screenshot(page, "recovery-form");
  await page.getByLabel("Логин", { exact: true }).fill(username);
  const recoveryField = page.getByLabel("Код восстановления", { exact: true });
  await recoveryField.fill(code);
  const password = page.getByLabel("Новый пароль", { exact: true });
  const confirmation = page.getByLabel("Подтверждение нового пароля", { exact: true });
  await password.fill("short");
  await confirmation.fill("short");
  await page.getByRole("button", { name: "Изменить пароль" }).click();
  await expect(page.getByRole("alert")).toHaveText("Пароль короче 8 символов");
  await screenshot(page, "validation-error", [recoveryField, password, confirmation]);
  await password.fill(newPassword);
  await confirmation.fill(newPassword);
  await page.getByRole("button", { name: "Изменить пароль" }).click();
  await expect(page.getByRole("heading", { name: "Пароль изменён" })).toBeVisible();
  const replacement = await issued.inputValue();
  expect(/^[A-Za-z0-9_-]{22}$/.test(replacement) && replacement !== code).toBe(true);
  await screenshot(page, "recovery-success", [issued]);

  await page.getByRole("button", { name: "Перейти ко входу" }).click();
  await page.getByLabel("Логин", { exact: true }).fill(username);
  await page.getByLabel("Пароль", { exact: true }).fill(originalPassword);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Неверный логин или пароль");
  await page.getByLabel("Пароль", { exact: true }).fill(newPassword);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Сообщения" })).toBeVisible();
});
