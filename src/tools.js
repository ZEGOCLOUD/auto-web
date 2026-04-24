"use strict";

const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { z } = require("@midscene/core");
const { ScreenshotItem } = require("@midscene/core");
const { PuppeteerAgent } = require("@midscene/web/puppeteer");
const { StaticPage } = require("@midscene/web/static");
const {
  generateToolsFromActionSpace,
  generateCommonTools,
} = require("@midscene/shared/mcp/tool-generator");
const { browserManager } = require("./browser");

const STATE_FILE = join(tmpdir(), "zegocloud-auto-web-tabs.json");

// CLI metadata: map schema key "tab.name" to CLI option "--tab"
const TAB_CLI_METADATA = {
  options: {
    "tab.name": {
      preferredName: "tab",
      aliases: [],
    },
  },
};

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      return JSON.parse(readFileSync(STATE_FILE, "utf-8"));
    }
  } catch {}
  return { tabs: {}, defaultTab: null };
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

class ZegoWebTools {
  constructor() {
    this.toolDefinitions = [];
    this.agentCache = new Map(); // tabName -> PuppeteerAgent (in-process)
    this.state = loadState();
  }

  // --- Browser / page helpers ---

  async getBrowser() {
    const { browser } = await browserManager.getOrLaunch();
    browserManager.activeBrowser = browser;
    return browser;
  }

  async findPageByTargetId(browser, targetId) {
    const pages = await browser.pages();
    for (const page of pages) {
      const target = page.target();
      if (target._targetId === targetId) {
        return page;
      }
    }
    return null;
  }

  async getOrCreateAgent(tabName) {
    // Check in-process cache first
    if (this.agentCache.has(tabName)) {
      const { agent, page } = this.agentCache.get(tabName);
      if (!page.isClosed()) return agent;
      this.agentCache.delete(tabName);
    }

    const tabInfo = this.state.tabs[tabName];
    if (!tabInfo) return null;

    const browser = await this.getBrowser();
    const page = await this.findPageByTargetId(browser, tabInfo.targetId);

    if (!page) {
      // Page no longer exists in browser - clean up
      delete this.state.tabs[tabName];
      saveState(this.state);
      return null;
    }

    const agent = new PuppeteerAgent(page);
    this.agentCache.set(tabName, { agent, page });
    return agent;
  }

  // --- Tab management ---

  async connectTab(url, tabName) {
    if (!url) throw new Error("--url is required");
    if (!tabName) throw new Error("--tab is required (tab name)");

    // If tab already exists in state, try to reuse or re-create
    if (this.state.tabs[tabName]) {
      const agent = await this.getOrCreateAgent(tabName);
      if (agent) {
        this.state.defaultTab = tabName;
        saveState(this.state);
        return this.buildTextResult(
          `Switched to existing tab "${tabName}" (${this.state.tabs[tabName].url})`
        );
      }
      // Tab was closed - will be recreated below
    }

    // Create new page and navigate
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    await page.goto(url, { timeout: 30000, waitUntil: "domcontentloaded" });

    const target = page.target();
    const targetId = target._targetId;

    const agent = new PuppeteerAgent(page);
    this.agentCache.set(tabName, { agent, page });

    // Persist to state file
    this.state.tabs[tabName] = { targetId, url, createdAt: Date.now() };
    this.state.defaultTab = tabName;
    saveState(this.state);

    return this.buildTextResult(`Connected tab "${tabName}" to ${url}`);
  }

  async getAgentForTab(tabName) {
    const name = tabName || this.state.defaultTab;
    if (!name) {
      throw new Error(
        'No tab selected. Use "connect --url <url> --tab <name>" first, or specify --tab <name>.'
      );
    }

    const agent = await this.getOrCreateAgent(name);
    if (!agent) {
      throw new Error(
        `Tab "${name}" not found. Use "connect --url <url> --tab ${name}" to create it.`
      );
    }

    this.state.defaultTab = name;
    saveState(this.state);
    return agent;
  }

  async closeTabByName(tabName) {
    if (!tabName) throw new Error("--tab is required (tab name)");

    const agent = await this.getOrCreateAgent(tabName);
    if (!agent) {
      return this.buildTextResult(`Tab "${tabName}" not found`);
    }

    try { await agent.destroy(); } catch {}
    const { page } = this.agentCache.get(tabName) || {};
    try { if (page) await page.close(); } catch {}

    this.agentCache.delete(tabName);
    delete this.state.tabs[tabName];

    if (this.state.defaultTab === tabName) {
      const remaining = Object.keys(this.state.tabs);
      this.state.defaultTab =
        remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    saveState(this.state);
    return this.buildTextResult(`Closed tab "${tabName}"`);
  }

  // --- IMidsceneTools interface ---

  async initTools() {
    this.toolDefinitions = [];
    this.toolDefinitions.push(...this.preparePlatformTools());

    const tempDevice = new StaticPage({
      screenshot: ScreenshotItem.create("", Date.now()),
      shotSize: { width: 1920, height: 1080 },
      shrunkShotToLogicalRatio: 1,
    });
    const actionSpace = tempDevice.actionSpace();
    const initArgSchema = this.getInitArgSchema();

    const actionTools = generateToolsFromActionSpace(
      actionSpace,
      (args) => this.getAgentForTab(this.extractTabName(args)),
      (args) => this.sanitizeArgs(args),
      initArgSchema,
      TAB_CLI_METADATA
    );

    const commonTools = generateCommonTools(
      (args) => this.getAgentForTab(this.extractTabName(args)),
      initArgSchema,
      TAB_CLI_METADATA
    );

    this.toolDefinitions.push(...actionTools, ...commonTools);
  }

  getToolDefinitions() {
    return this.toolDefinitions;
  }

  async destroy() {
    // Destroy agents but keep pages open (browser persists)
    for (const [name, { agent }] of this.agentCache) {
      try { await agent.destroy(); } catch {}
    }
    this.agentCache.clear();
    browserManager.disconnect();
  }

  // --- Init arg handling ---

  getInitArgSchema() {
    return {
      "tab.name": z
        .string()
        .optional()
        .describe("Tab name to operate on (uses last connected tab if omitted)"),
    };
  }

  extractTabName(args) {
    return args["tab.name"] || args.tab || args.name;
  }

  sanitizeArgs(args) {
    const clean = { ...args };
    delete clean["tab.name"];
    delete clean.tab;
    delete clean.name;
    return clean;
  }

  // --- Platform tools ---

  preparePlatformTools() {
    const connectTool = {
      description: "Create a named tab connected to a URL, or switch to an existing tab",
      schema: {
        url: z.string().describe("URL to connect to"),
        "tab.name": z.string().describe("Unique name for this tab"),
      },
      cli: TAB_CLI_METADATA,
      handler: async (args) => {
        try {
          return await this.connectTab(args.url, this.extractTabName(args));
        } catch (e) {
          return this.buildErrorResult(e.message);
        }
      },
    };

    const closeTabTool = {
      description: "Close a specific tab by name",
      schema: {
        "tab.name": z.string().describe("Name of tab to close"),
      },
      cli: TAB_CLI_METADATA,
      handler: async (args) => {
        try {
          return await this.closeTabByName(this.extractTabName(args));
        } catch (e) {
          return this.buildErrorResult(e.message);
        }
      },
    };

    const disconnectTool = {
      description: "Disconnect all tabs and clear state (browser stays running)",
      schema: {},
      handler: async () => {
        for (const [name, { agent }] of this.agentCache) {
          try { await agent.destroy(); } catch {}
        }
        this.agentCache.clear();
        this.state = { tabs: {}, defaultTab: null };
        saveState(this.state);
        browserManager.disconnect();
        return this.buildTextResult("Disconnected all tabs");
      },
    };

    const closeTool = {
      description: "Close the browser completely and release all resources",
      schema: {},
      handler: async () => {
        await this.destroy();
        await browserManager.closeBrowser();
        this.state = { tabs: {}, defaultTab: null };
        saveState(this.state);
        return this.buildTextResult("Browser closed");
      },
    };

    const listTabsTool = {
      description: "List all connected tabs",
      schema: {},
      handler: async () => {
        const tabNames = Object.keys(this.state.tabs);
        if (tabNames.length === 0) {
          return this.buildTextResult("No tabs connected");
        }
        const lines = ["Connected tabs:"];
        for (const name of tabNames) {
          const { url } = this.state.tabs[name];
          const marker = name === this.state.defaultTab ? " (default)" : "";
          lines.push(`  ${name}: ${url}${marker}`);
        }
        return this.buildTextResult(lines.join("\n"));
      },
    };

    // Return with both underscore and hyphen aliases
    return [
      { name: "web_connect", ...connectTool },
      { name: "web_close_tab", ...closeTabTool },
      { name: "web_close-tab", ...closeTabTool, hidden: true },
      { name: "web_disconnect", ...disconnectTool },
      { name: "web_list_tabs", ...listTabsTool },
      { name: "web_list-tabs", ...listTabsTool, hidden: true },
    ];
  }

  // --- Helpers ---

  buildTextResult(text) {
    return { content: [{ type: "text", text }] };
  }

  buildErrorResult(message) {
    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
}

module.exports = { ZegoWebTools };
