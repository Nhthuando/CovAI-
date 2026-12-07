import { expect } from "@playwright/test";
import { dismissTours, uiLogin } from "../../helpers/ui.mjs";

export const loaded = { timeout: 20_000 };

const ADMIN_TABS = {
  overview: {
    name: "Overview & Analytics",
    testId: "admin-tab-overview",
  },
  users: {
    name: "User Management",
    testId: "admin-tab-users",
  },
  "ai-quota": {
    name: "AI Quota",
    testId: "admin-tab-ai-quota",
  },
};

export async function clickWhenEnabled(locator) {
  await expect(locator).toBeEnabled(loaded);
  await locator.click();
}

export async function uiSignIn(page, user, expectedUrl = /\/projects(?:\?|$)/) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(expectedUrl, loaded);
}

export function getAdminNavLink(page) {
  return page
    .getByTestId("nav-admin-link")
    .or(page.getByRole("link", { name: /^Admin$/i }))
    .or(page.getByRole("button", { name: /^Admin$/i }));
}

export async function navigateToAdminFromProjects(page) {
  const adminLink = getAdminNavLink(page).first();
  await expect(adminLink).toBeVisible(loaded);
  await adminLink.click();
  await expect(page).toHaveURL(/\/admin(?:\?|$)/, loaded);
  await expect(page.getByTestId("admin-page")).toBeVisible(loaded);
}

export function getAdminTabLocator(page, tabKey) {
  const meta = ADMIN_TABS[tabKey];
  if (!meta) {
    throw new Error(`Unknown admin tab key: ${tabKey}`);
  }
  return page
    .getByRole("tab", { name: meta.name })
    .or(page.getByTestId(meta.testId))
    .first();
}

export async function switchAdminTab(page, tabKey) {
  const tab = getAdminTabLocator(page, tabKey);
  await expect(tab).toBeVisible(loaded);
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true", loaded);
  return tab;
}

export async function confirmDialogAction(page, confirmButtonMatcher) {
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible(loaded);
  const confirmBtn = dialog.getByRole("button", { name: confirmButtonMatcher });
  await clickWhenEnabled(confirmBtn);
  await expect(dialog).toBeHidden(loaded);
}

export async function inspectSleekIndustrialDarkMode(page) {
  return page.evaluate(() => {
    const html = document.documentElement;
    const htmlStyles = getComputedStyle(html);
    const bodyStyles = getComputedStyle(document.body);
    const adminRoot = document.querySelector('[data-testid="admin-page"]');
    const adminStyles = adminRoot ? getComputedStyle(adminRoot) : null;

    function parseRgbLuminance(colorStr) {
      const m = String(colorStr || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (!m) return null;
      const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])].map((c) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }

    const targets = adminRoot
      ? [adminRoot, ...adminRoot.querySelectorAll("div, section, button, [role='tab'], table")]
      : [document.body];

    const gradientViolations = [];
    for (const el of targets.slice(0, 120)) {
      const bgImg = getComputedStyle(el).backgroundImage;
      if (bgImg && bgImg !== "none") {
        gradientViolations.push({
          tag: el.tagName,
          testId: el.getAttribute("data-testid"),
          backgroundImage: bgImg,
        });
      }
    }

    const kpiValues = Array.from(
      document.querySelectorAll('[data-testid^="admin-kpi-"]'),
    ).map((card) => {
      const candidates = [card, ...card.querySelectorAll("span, div, p, strong")];
      const tabularNode = candidates.find((n) =>
        getComputedStyle(n).fontVariantNumeric.includes("tabular-nums"),
      );
      return {
        testId: card.getAttribute("data-testid"),
        hasTabularNums: Boolean(tabularNode),
        fontVariantNumeric: tabularNode
          ? getComputedStyle(tabularNode).fontVariantNumeric
          : getComputedStyle(card).fontVariantNumeric,
      };
    });

    let uiChromeText = document.body.innerText;
    if (adminRoot) {
      const clone = adminRoot.cloneNode(true);
      clone.querySelectorAll("tbody").forEach((el) => el.remove());
      uiChromeText = clone.textContent || "";
    }
    const hasVietnameseDiacritics =
      /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i.test(
        uiChromeText,
      );

    return {
      dataTheme: html.getAttribute("data-theme"),
      colorBgVar: htmlStyles.getPropertyValue("--color-bg").trim(),
      colorSurfaceVar: htmlStyles.getPropertyValue("--color-surface").trim(),
      bodyBg: bodyStyles.backgroundColor,
      bodyLuminance: parseRgbLuminance(bodyStyles.backgroundColor),
      adminBg: adminStyles?.backgroundColor || null,
      adminLuminance: adminStyles
        ? parseRgbLuminance(adminStyles.backgroundColor)
        : null,
      gradientViolations,
      kpiValues,
      hasVietnameseDiacritics,
    };
  });
}
