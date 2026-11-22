import {
  _electron as electron,
  test,
  expect,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { privateKeyToAccount } from "viem/accounts";

// Extend the Window interface to include electronAPI for type safety
declare global {
  interface Window {
    electronAPI?: {
      web3?: {
        getAddress: () => Promise<any>;
      };
    };
  }
}

const electronPath = require("electron");
const fs = require("node:fs");

/**
 * Dummy key: valid shape (64 hex chars), never funded, never used.
 * The address is derived locally by viem, so no network access is needed.
 */
const TEST_PRIVATE_KEY =
  "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/**
 * A scratch profile has no onboarding flag, so the landing/onboarding flow
 * shows up. Click through it (same pattern as native-tools.spec.ts).
 */
async function dismissOnboarding(page: Page): Promise<void> {
  await page.waitForTimeout(1500); // let the app settle
  const getStarted = page.locator('button:has-text("Get Started")').first();
  if (await getStarted.count()) {
    await getStarted.click({ force: true });
    await page.waitForTimeout(2000);
    for (let i = 0; i < 8; i++) {
      const next = page
        .locator(
          'button:has-text("Continue"), button:has-text("Next"), button:has-text("Get Started"), button:has-text("Skip"), button:has-text("Finish"), button:has-text("Done"), button:has-text("Configure Your Agent"), button:has-text("Explore MosAIc")',
        )
        .first();
      if (!(await next.count())) break;
      await next.click({ force: true }).catch(() => {});
      await page.waitForTimeout(1200);
    }
  }
}

/** The sidebar renders a top-left toggle button when closed. */
async function openSidebarIfClosed(page: Page): Promise<void> {
  const sidebarToggle = page.locator("button.absolute.top-4.left-4").first();
  if (await sidebarToggle.count()) {
    await sidebarToggle.click({ force: true }).catch(() => {});
    await page.waitForTimeout(500);
  }
}

/**
 * Wallet import goes through a dedicated sandboxed BrowserWindow
 * (electron/main.ts: `web3:open-secure-import-window`), not through the main
 * app UI. The point of this test is to prove that path end-to-end: the key is
 * typed into the isolated window, the main process persists it, and the main
 * window only ever learns the derived address.
 */
test("secure wallet import: key entered in isolated window, derived address surfaces in main window", async () => {
  const expectedAddress = privateKeyToAccount(
    TEST_PRIVATE_KEY as `0x${string}`,
  ).address.toLowerCase();

  // Isolated scratch profile. The wallet key lives under
  // app.getPath("userData"), so a throwaway userData dir is what keeps this
  // test from reading, overwriting or deleting the developer's real wallet.
  // MOSAIC_ALLOW_MULTI_INSTANCE avoids fighting the installed app for the
  // single-instance lock (see electron/main.ts:218, 228).
  const userDataDir = `/tmp/mosaic-e2e-secure-import-${Date.now()}`;
  let electronApp: ElectronApplication | undefined;

  try {
    electronApp = await electron.launch({
      executablePath: electronPath,
      args: ["."],
      env: {
        ...process.env,
        MOSAIC_ALLOW_MULTI_INSTANCE: "1",
        MOSAIC_USER_DATA_DIR: userDataDir,
      } as any,
    });

    const page = await electronApp.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await dismissOnboarding(page);
    await openSidebarIfClosed(page);

    // Navigate to Web3 via the sidebar
    await page.locator('button:has-text("Web3")').first().click();

    // Wait for the wallet section to render its (key-less) actions
    await page.waitForFunction(
      () => document.body.innerText.includes("Import in secure window"),
      null,
      { timeout: 20000 },
    );

    // Guard: the whole point of the scratch profile is that there is no wallet
    // here yet. A "Delete Wallet" button means we are pointed at real user data,
    // and clicking it would destroy the developer's key — so fail loudly instead.
    expect(
      await page.locator('button[title="Delete Wallet"]').count(),
      "scratch profile must not contain a pre-existing wallet (is userData isolated?)",
    ).toBe(0);

    // The main renderer must offer exactly the key-less actions: generation,
    // clipboard import, and the secure window. No key input lives here.
    await expect(
      page.locator('button:has-text("Generate new wallet")'),
    ).toBeVisible();
    await expect(
      page.locator('button:has-text("Import from clipboard")'),
    ).toBeVisible();

    // Arm the window listener BEFORE the click so the new window cannot be missed.
    const secureWindowPromise = electronApp.waitForEvent("window", {
      timeout: 20000,
    });

    await page
      .locator('button:has-text("Import in secure window")')
      .first()
      .click();

    const importWindow = await secureWindowPromise;

    // The secure window is a data: URL with a password input (#key) and a submit
    // button (#submit) — see SECURE_IMPORT_HTML in electron/main.ts.
    await importWindow.waitForSelector("#key", {
      state: "visible",
      timeout: 20000,
    });
    await expect(importWindow.locator("#submit")).toHaveText(/import/i);

    // Arm the close listener BEFORE submitting: the window closes itself only
    // after the main process confirms the key was saved.
    const closedPromise = importWindow.waitForEvent("close", {
      timeout: 20000,
    });

    await importWindow.locator("#key").fill(TEST_PRIVATE_KEY);
    await importWindow.locator("#submit").click();

    try {
      await closedPromise;
    } catch {
      // The window stays open and alerts on failure — surface what it said
      // instead of a bare timeout.
      const bodyText = await importWindow
        .locator("body")
        .innerText()
        .catch(() => "<unreadable>");
      throw new Error(
        `secure import window did not close (import failed?); body text: ${bodyText.replace(/\s+/g, " ").trim()}`,
      );
    }

    // Main window now reflects a stored wallet.
    await page
      .locator("text=Private Key Stored")
      .first()
      .waitFor({ timeout: 15000 });
    await expect(page.locator('button[title="Delete Wallet"]')).toHaveCount(1);

    // Read the derived address from the app's web3 API and compare. The main
    // window never saw the key — only this address.
    const derived = (await page.evaluate(async () => {
      try {
        const res = await window.electronAPI?.web3?.getAddress();
        if (res?.data?.address) return res.data.address;
        if (res?.address) return res.address;
        return null;
      } catch (e) {
        return null;
      }
    })) as string | null;

    expect(derived, "derived address from web3.getAddress()").not.toBeNull();
    expect(derived!.toLowerCase()).toBe(expectedAddress.toLowerCase());
  } finally {
    await electronApp?.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
