import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SOCKETS_DIR, agentBrowserSession, ensureSocketsDir } from "shared";
import type { Terminal } from "@zenbu-labs/pixel/terminal";

import { control } from "./control";
import { browsers, describe, recordKey, targets } from "./instances";
import type { Browser, TabTarget } from "./instances";

const DIST_ROOT = process.env.TERMINAL_BROWSER_DIST_ROOT ?? null;

interface AgentTab {
  tabId: string;
  targetId: string;
  active: boolean;
}

interface Selection {
  browser: Browser;
  tab: TabTarget | null;
}

export interface ActionOptions {
  browserKey?: string;
  tabId?: number;
  targetId?: string;
  follow: boolean;
  done: boolean;
  passthrough: string[];
}

function repoScript(): string {
  return path.resolve(__dirname, "..", "..", "scripts", "agent-browser.sh");
}

export function agentBrowserPath(): string {
  const override = process.env.TERMINAL_BROWSER_AGENT;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`TERMINAL_BROWSER_AGENT points at a missing file: ${override}`);
    }
    return override;
  }
  if (DIST_ROOT) {
    const shipped = path.join(DIST_ROOT, "agent-browser", "bin", "agent-browser");
    if (fs.existsSync(shipped)) return shipped;
    throw new Error(`missing ${shipped} — the release is incomplete`);
  }
  const script = repoScript();
  if (!fs.existsSync(script)) throw new Error(`missing ${script}`);
  return execFileSync(script, ["--path"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

function sessionName(browser: Browser): string {
  return agentBrowserSession(recordKey(browser));
}

function childEnv(): NodeJS.ProcessEnv {
  ensureSocketsDir();
  return { ...process.env, AGENT_BROWSER_SOCKET_DIR: SOCKETS_DIR };
}

function runAgent(binary: string, args: string[]): { status: number; stdout: string } {
  const result = spawnSync(binary, args, {
    encoding: "utf8",
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

function agentError(stdout: string): string {
  try {
    const parsed = JSON.parse(stdout) as { error?: unknown };
    if (typeof parsed.error === "string") return `: ${parsed.error}`;
  } catch {}
  return stdout.trim() ? `: ${stdout.trim()}` : "";
}

function parseTabs(stdout: string): AgentTab[] {
  const parsed = JSON.parse(stdout) as { data?: { tabs?: unknown[] }; tabs?: unknown[] };
  const rows = (parsed.data?.tabs ?? parsed.tabs ?? []) as Record<string, unknown>[];
  return rows.map((row) => ({
    tabId: String(row.tabId ?? ""),
    targetId: String(row.targetId ?? ""),
    active: row.active === true,
  }));
}

function connectAgent(binary: string, browser: Browser) {
  const session = sessionName(browser);
  const port = String(browser.cdpPort);
  const listing = runAgent(binary, ["--session", session, "--cdp", port, "tab", "list", "--json"]);
  if (listing.status === 0) return;
  const reconnect = runAgent(binary, ["--session", session, "connect", port, "--json"]);
  if (reconnect.status !== 0) {
    throw new Error(
      `could not connect agent-browser to terminal browser ${recordKey(browser)} on port ${port}${agentError(reconnect.stdout)}`,
    );
  }
}

// Pinned, agent-browser stays on the tab it is given. Otherwise it moves to any page that opens in the
// profile, which can be the user's. The first connection is not pinned: that would open a blank tab.
function agentTabs(binary: string, browser: Browser): AgentTab[] {
  connectAgent(binary, browser);
  const listing = runAgent(binary, ["--session", sessionName(browser), "--pin-tab", "tab", "list", "--json"]);
  if (listing.status !== 0) throw new Error(`agent-browser could not list tabs${agentError(listing.stdout)}`);
  return parseTabs(listing.stdout);
}

// agent-browser lists the pages of every browser in the profile, so only the target tells them apart.
function matchTab(agentView: AgentTab[], tab: TabTarget): AgentTab {
  const match = agentView.find((entry) => entry.targetId === tab.targetId);
  if (!match) throw new Error(`agent-browser does not see terminal browser tab ${tab.id} (${tab.url}) yet`);
  return match;
}

async function select(terminal: Terminal | null, options: ActionOptions): Promise<Selection> {
  const all = await browsers(terminal);
  if (all.length === 0) throw new Error("no terminal browsers running — start one with: terminal-browser open");

  if (options.targetId) {
    for (const browser of all) {
      const tab = (await targets(browser)).find((entry) => entry.targetId === options.targetId);
      if (tab) return { browser, tab };
    }
    throw new Error(`no tab with target id ${options.targetId}`);
  }

  let candidates = all;
  if (options.browserKey) {
    candidates = all.filter((browser) => recordKey(browser) === options.browserKey);
    if (candidates.length === 0) {
      throw new Error(
        `no browser ${options.browserKey}\n\nrunning:\n  ${all.map(describe).join("\n  ")}`,
      );
    }
  } else {
    const here = all.filter((browser) => browser.inCurrentTab);
    if (here.length === 0) {
      throw new Error(
        `no terminal browser in this terminal tab — pass --browser <id>\n\nrunning:\n  ${all
          .map(describe)
          .join("\n  ")}`,
      );
    }
    candidates = here;
  }
  if (candidates.length > 1) {
    throw new Error(
      `several browsers match — pass --browser <id>\n\nmatching:\n  ${candidates
        .map(describe)
        .join("\n  ")}`,
    );
  }

  const browser = candidates[0];
  const tabs = await targets(browser);
  if (options.tabId === undefined) {
    return { browser, tab: tabs.find((tab) => tab.active) ?? tabs[0] ?? null };
  }
  const tab = tabs.find((entry) => entry.id === options.tabId);
  if (!tab) {
    const known = tabs.map((entry) => `${entry.id} ${entry.url}`).join("\n  ");
    throw new Error(`no tab ${options.tabId} in browser ${recordKey(browser)}\n\ntabs:\n  ${known}`);
  }
  return { browser, tab };
}

const BLOCKED_COMMANDS = new Map([
  ["launch", "terminal-browser drives the browser you already have open — use: terminal-browser open"],
  ["install", "terminal-browser never downloads a second browser engine"],
  ["connect", "terminal-browser manages the CDP connection for you"],
  ["disconnect", "terminal-browser manages the CDP connection for you"],
]);

const BLOCKED_FLAGS = new Map([
  ["--cdp", "terminal-browser picks the port from the browser you target"],
  ["--auto-connect", "terminal-browser picks the port from the browser you target"],
  ["--session", "terminal-browser names the session after the browser you target"],
  ["--headed", "the browser is already visible in your terminal"],
  ["--executable-path", "terminal-browser drives its own browser, not another engine"],
  ["--profile", "terminal-browser drives its own browser, not another engine"],
  ["--provider", "terminal-browser drives the local browser, not a cloud one"],
]);

function checkGuardrails(args: string[]) {
  for (const arg of args) {
    const flag = arg.split("=")[0];
    const reason = BLOCKED_FLAGS.get(flag);
    if (reason) throw new Error(`${flag} is not available through terminal-browser action — ${reason}`);
  }
  const command = args.find((arg) => !arg.startsWith("-"));
  if (!command) return;
  const reason = BLOCKED_COMMANDS.get(command);
  if (reason) throw new Error(`${command} is not available through terminal-browser action — ${reason}`);
}

async function interceptTabLifecycle(
  selection: Selection,
  args: string[],
): Promise<unknown | null> {
  const positional = args.filter((arg) => !arg.startsWith("-"));
  const [command, sub, value] = positional;
  if (command === "open") {
    return control(selection.browser.socket, { cmd: "open-tab", url: sub });
  }
  if (command !== "tab") return null;
  if (sub === "new") {
    return control(selection.browser.socket, { cmd: "open-tab", url: value });
  }
  if (sub === "close") {
    const id = value ? Number(value.replace(/^t/, "")) : requireTab(selection).id;
    if (!Number.isFinite(id)) throw new Error(`cannot read a tab id from ${value}`);
    return control(selection.browser.socket, { cmd: "close-tab", tab: id });
  }
  return null;
}

interface Question {
  browser: string;
  tab: number;
  type: string;
  message: string;
  sure: boolean;
}

// On another tab it would have to switch first, and it cannot switch to a stopped page.
function agentCanAnswer(binary: string, browser: Browser, tab: TabTarget, question: Question): boolean {
  const session = sessionName(browser);
  if (!fs.existsSync(path.join(SOCKETS_DIR, `${session}.sock`))) return false;
  const status = runAgent(binary, ["--session", session, "dialog", "status", "--json"]);
  if (status.status !== 0) return false;
  const { data } = JSON.parse(status.stdout) as { data?: { hasDialog?: boolean; type?: string; message?: string } };
  if (!data?.hasDialog || data.type !== question.type || data.message !== question.message) return false;
  const listing = runAgent(binary, ["--session", session, "tab", "list", "--json"]);
  return listing.status === 0 && parseTabs(listing.stdout).some((entry) => entry.active && entry.targetId === tab.targetId);
}

// agent-browser can neither connect to a page that a question has stopped nor answer one that opened
// before it came, so the browser answers those itself.
async function handleQuestion(
  binary: string,
  { browser, tab }: { browser: Browser; tab: TabTarget },
  args: string[],
): Promise<number | null> {
  const question = (await control(browser.socket, { cmd: "question", tab: tab.id })) as Question | null;
  if (!question) return null;
  const asked = question.message && `: "${question.message}"`;
  const accept = `accept${question.type === "prompt" ? " <text>" : ""}`;
  if (question.browser !== recordKey(browser) || question.tab !== tab.id) {
    const own = `terminal-browser action --browser ${question.browser} --tab ${question.tab} -- dialog`;
    throw new Error(
      `tab ${tab.id} of browser ${recordKey(browser)} ${question.sure ? "is stopped" : "does not answer while it loads, perhaps"} until a question in tab ${question.tab} of browser ${question.browser} is answered${asked}\nanswer it with: ${own} ${accept}\n            or: ${own} dismiss`,
    );
  }
  const [command, response, text] = args.filter((arg) => !arg.startsWith("--"));
  // agent-browser would try a screenshot, which a stopped page never gives.
  if (command !== "screenshot" && agentCanAnswer(binary, browser, tab, question)) return null;

  const print = (data: object, text: string) => {
    const json = args.includes("--json");
    process.stdout.write(`${json ? JSON.stringify({ success: true, data, error: null }) : text}\n`);
    return 0;
  };
  if (command === "dialog" && (response === "accept" || response === "dismiss")) {
    const accepted = response === "accept";
    await control(browser.socket, { cmd: "answer", tab: tab.id, accepted, text });
    return print({ handled: true, accepted }, "✓ Done");
  }
  if (command === "dialog" && response === "status") {
    const { type, message } = question;
    return print({ hasDialog: true, type, message }, `JavaScript ${type} dialog is open${asked}`);
  }
  throw new Error(
    `A JavaScript ${question.type} dialog is blocking the page${asked}. Resolve it with \`dialog ${accept}\` or \`dialog dismiss\`, then retry.`,
  );
}

function requireTab({ browser, tab }: Selection): TabTarget {
  if (!tab) throw new Error(`browser ${recordKey(browser)} has no tabs — open one with: terminal-browser action -- open <url>`);
  return tab;
}

export async function actionCommand(terminal: Terminal | null, options: ActionOptions) {
  const selection = await select(terminal, options);
  const { browser } = selection;

  if (options.done) {
    const reply = await control(browser.socket, { cmd: "agent-release" });
    process.stdout.write(`${JSON.stringify(reply, null, 2)}\n`);
    return 0;
  }

  if (options.passthrough.length === 0) {
    throw new Error("nothing to run — pass a command after --, e.g. terminal-browser action -- snapshot");
  }
  checkGuardrails(options.passthrough);
  if (selection.tab) await control(browser.socket, { cmd: "agent-touch", tab: selection.tab.id }).catch(() => {});

  const intercepted = await interceptTabLifecycle(selection, options.passthrough);
  if (intercepted !== null) {
    process.stdout.write(`${JSON.stringify(intercepted, null, 2)}\n`);
    return 0;
  }

  const tab = requireTab(selection);

  if (browser.cdpPort === null) {
    throw new Error(`browser ${recordKey(browser)} has no debugging port`);
  }
  if (!tab.targetId) {
    throw new Error(`tab ${tab.id} has no CDP target yet — is the page still starting?`);
  }

  const binary = agentBrowserPath();
  const handled = await handleQuestion(binary, { browser, tab }, options.passthrough);
  if (handled !== null) return handled;

  const session = sessionName(browser);
  const match = matchTab(agentTabs(binary, browser), tab);
  if (!match.active) {
    const switched = runAgent(binary, ["--session", session, "tab", match.tabId]);
    if (switched.status !== 0) throw new Error(`agent-browser could not switch to ${match.tabId}`);
  }
  if (options.follow && !tab.active) {
    await control(browser.socket, { cmd: "activate-tab", tab: tab.id });
  }

  const child = spawnSync(binary, ["--session", session, ...options.passthrough], {
    env: childEnv(),
    stdio: "inherit",
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}
