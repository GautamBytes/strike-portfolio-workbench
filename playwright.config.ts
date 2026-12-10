import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveChromiumExecutablePath(): string | undefined {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (override) {
    if (!isExecutableFile(override)) {
      throw new Error(
        `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="${override}" does not exist or is not executable. ` +
          `Point it to a valid Chrome/Chromium binary or unset it to use macOS Chrome / Playwright-managed Chromium.`
      );
    }
    return override;
  }

  if (isExecutableFile(MAC_CHROME_PATH)) {
    return MAC_CHROME_PATH;
  }

  // Omit executablePath so Playwright launches its managed Chromium (`npx playwright install chromium`)
  return undefined;
}

const executablePath = resolveChromiumExecutablePath();

export default defineConfig({
  testDir: './tests',
  testMatch: /.*\.e2e\.spec\.ts/,
  timeout: 60_000,
  retries: 0,
  workers: 1,
  use: {
    browserName: 'chromium',
    headless: true,
    launchOptions: executablePath ? { executablePath } : {},
  },
});
