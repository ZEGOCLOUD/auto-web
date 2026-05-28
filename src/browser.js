"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { readFile, writeFile, unlink, mkdir } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const puppeteer = require("puppeteer-core");

const ENDPOINT_FILE = join(tmpdir(), "zegocloud-auto-web-endpoint");
const USER_DATA_DIR = join(tmpdir(), "zegocloud-auto-web-profile");

function getSystemChromePath() {
  const platform = process.platform;
  const paths = {
    darwin: [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ],
    win32: [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ],
    linux: [
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium-browser",
      "/usr/bin/chromium",
    ],
  };
  return (paths[platform] || []).find((p) => existsSync(p));
}

function resolveChromePath() {
  const envPath = process.env.MIDSCENE_MCP_CHROME_PATH;
  if (envPath && envPath !== "auto" && existsSync(envPath)) return envPath;
  const systemPath = getSystemChromePath();
  if (systemPath) return systemPath;
  throw new Error(
    "Chrome not found. Install Google Chrome or set MIDSCENE_MCP_CHROME_PATH."
  );
}

const browserManager = {
  activeBrowser: null,

  async getOrLaunch() {
    // Try to reuse existing browser
    if (existsSync(ENDPOINT_FILE)) {
      try {
        const endpoint = (await readFile(ENDPOINT_FILE, "utf-8")).trim();
        const browser = await puppeteer.connect({
          browserWSEndpoint: endpoint,
          defaultViewport: null,
        });
        return { browser, reused: true };
      } catch {
        try {
          await unlink(ENDPOINT_FILE);
        } catch {}
      }
    }

    // Launch new Chrome
    const wsEndpoint = await this.launchDetachedChrome();
    await writeFile(ENDPOINT_FILE, wsEndpoint);
    const browser = await puppeteer.connect({
      browserWSEndpoint: wsEndpoint,
      defaultViewport: null,
    });
    return { browser, reused: false };
  },

  async launchDetachedChrome() {
    const chromePath = resolveChromePath();
    await mkdir(USER_DATA_DIR, { recursive: true });

    const args = [
      "--headless=new",
      `--user-data-dir=${USER_DATA_DIR}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-default-apps",
      "--disable-sync",
      "--disable-background-networking",
      "--password-store=basic",
      "--use-mock-keychain",
      "--window-size=1280,800",
      "--force-color-profile=srgb",
      // 自动授予媒体权限（麦克风、摄像头、屏幕共享）
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ];

    const proc = spawn(chromePath, args, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    proc.unref();

    return new Promise((resolve, reject) => {
      let output = "";
      const onData = (data) => {
        output += data.toString();
        const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          proc.stderr.removeListener("data", onData);
          resolve(match[1]);
        }
      };
      proc.stderr.on("data", onData);
      proc.on("exit", (code) => {
        proc.stderr.removeListener("data", onData);
        reject(
          new Error(
            `Chrome exited with code ${code}.\nChrome stderr: ${output}`
          )
        );
      });
      setTimeout(
        () =>
          reject(
            new Error(
              `Chrome launch timeout.\nChrome stderr: ${output}\nTip: try setting MIDSCENE_MCP_NO_SANDBOX=1 if running in a container.`
            )
          ),
        15000
      );
    });
  },

  async closeBrowser() {
    if (!existsSync(ENDPOINT_FILE)) return;
    try {
      const endpoint = (await readFile(ENDPOINT_FILE, "utf-8")).trim();
      const browser = await puppeteer.connect({
        browserWSEndpoint: endpoint,
      });
      await browser.close();
    } catch {}
    try {
      await unlink(ENDPOINT_FILE);
    } catch {}
  },

  disconnect() {
    if (this.activeBrowser) {
      this.activeBrowser.disconnect();
      this.activeBrowser = null;
    }
  },
};

module.exports = { browserManager };
