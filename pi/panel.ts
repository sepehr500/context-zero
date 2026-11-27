/**
 * The /coz manager panel, modeled on Pi's /mcp: a server list (attention first) that refreshes while
 * servers connect, a per-server action menu, a tool browser, and a sign-in screen.
 *
 * Every action runs the coz CLI as a child process, so no MCP code is loaded into Pi.
 */
import { spawn } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSelectListTheme, keyHint } from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, SelectList, Spacer, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type ServerRow = {
  name: string;
  status: string; // ok | auth | error | untrusted | disabled | unknown
  tools: number;
  kind: "stdio" | "http";
  scope: "global" | "project";
  source: string;
  display?: string;
  description?: string;
  auth?: "signed-in" | "signed-out" | "none";
  enabled?: boolean;
  enabledBy?: "config" | "global" | "project";
  error?: string;
};

type ToolRow = { id: string; name: string; flag: string; summary: string };
type Exec = { stdout: string; stderr: string; code: number };

export type PanelDeps = {
  cwd: string;
  /** Git root (or cwd): where "in this project" choices apply. */
  projectRoot: string;
  bin: string;
  run: (args: string[], timeoutMs?: number) => Promise<Exec>;
  trust: (names: string[]) => number;
  onChanged: () => Promise<void>;
};

// ---------- view ----------

type Theme = { fg: (token: never, s: string) => string; bold: (s: string) => string };
type Tui = { requestRender: () => void };
type Keys = { matches: (data: string, action: string) => boolean };
type InputHandler = { handleInput?: (data: string) => void; capturesViewportInput?: boolean };

type Menu = {
  title: string;
  details?: string;
  error?: string;
  items: SelectItem[];
  selected?: string;
  empty?: string;
  confirmLabel: string;
  cancelLabel: string;
};

const MAX_VISIBLE = 12;

/** Floating, centered over the transcript (like a modal) instead of replacing the editor area. */
const POPUP = {
  overlay: true,
  overlayOptions: { anchor: "center", width: "72%", minWidth: 64, maxHeight: "85%", margin: 1 },
} as const;

class PanelView {
  private content: Container;
  private input?: InputHandler;
  private tui: Tui;
  private theme: Theme;
  private keys: Keys;
  constructor(tui: Tui, theme: Theme, keys: Keys) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.content = this.frame("Context Zero", [new Text(this.fg("muted", "Loading…"), 1, 1)]);
  }

  private fg(token: string, s: string): string {
    return this.theme.fg(token as never, s);
  }

  private frame(title: string, body: (Text | Spacer | SelectList)[], footer?: string): Container {
    const c = new Container();
    c.addChild(new Text(this.fg("accent", this.theme.bold(title)), 1, 0));
    for (const b of body) c.addChild(b);
    if (footer) {
      c.addChild(new Spacer(1));
      c.addChild(new Text(this.fg("dim", footer), 1, 0));
    }
    return c;
  }

  private set(content: Container, input?: InputHandler): void {
    this.content = content;
    this.input = input;
    this.tui.requestRender();
  }

  get capturesViewportInput(): boolean {
    return this.input?.capturesViewportInput === true;
  }

  /** A menu that rebuilds whenever `subscribe` fires (e.g. a server finished connecting). */
  menu(build: () => Menu, subscribe?: (rerender: () => void) => () => void): Promise<string | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      let selected: string | undefined;
      const finish = (v: string | undefined): void => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        resolve(v);
      };
      const render = (): void => {
        const m = build();
        const body: (Text | Spacer | SelectList)[] = [];
        if (m.details) body.push(new Text(this.fg("muted", m.details), 1, 0));
        if (m.error) body.push(new Text(this.fg("error", m.error), 1, 0));
        body.push(new Spacer(1));
        if (!m.items.length) {
          body.push(new Text(this.fg("muted", m.empty ?? "Nothing to show."), 1, 0));
          this.set(this.frame(m.title, body, keyHint("tui.select.cancel", m.cancelLabel)), {
            handleInput: (d) => this.keys.matches(d, "tui.select.cancel") && finish(undefined),
          });
          return;
        }
        const list = new SelectList(m.items, Math.min(m.items.length, MAX_VISIBLE), getSelectListTheme());
        const idx = m.items.findIndex((i) => i.value === (selected ?? m.selected));
        if (idx >= 0) list.setSelectedIndex(idx);
        selected = list.getSelectedItem()?.value;
        list.onSelectionChange = (i: SelectItem) => {
          selected = i.value;
        };
        list.onSelect = (i: SelectItem) => finish(i.value);
        list.onCancel = () => finish(undefined);
        body.push(list);
        const footer = [m.confirmLabel && keyHint("tui.select.confirm", m.confirmLabel), keyHint("tui.select.cancel", m.cancelLabel)].filter(Boolean).join(" • ");
        this.set(this.frame(m.title, body, footer), list);
      };
      render();
      unsubscribe = subscribe?.(() => !settled && render());
    });
  }

  /** Read-only text screen. With `onCancel`, esc calls it; `waitClose` resolves on esc/enter. */
  status(title: string, message: string, onCancel?: () => void): void {
    const body = [new Spacer(1), new Text(this.fg("muted", message), 1, 0)];
    this.set(
      this.frame(title, body, onCancel ? keyHint("tui.select.cancel", "cancel") : undefined),
      onCancel ? { handleInput: (d) => this.keys.matches(d, "tui.select.cancel") && onCancel() } : undefined,
    );
  }

  text(title: string, message: string): Promise<void> {
    return new Promise((resolve) => {
      const body = [new Spacer(1), new Text(message, 1, 0)];
      this.set(this.frame(title, body, keyHint("tui.select.cancel", "back")), {
        handleInput: (d) => (this.keys.matches(d, "tui.select.cancel") || this.keys.matches(d, "tui.select.confirm")) && resolve(),
      });
    });
  }

  handleInput(data: string): void {
    this.input?.handleInput?.(data);
    this.tui.requestRender();
  }

  /** A rounded box: every inner line is padded to full width so the transcript never shows through. */
  render(width: number): string[] {
    const inner = Math.max(10, width - 2);
    const b = (t: string): string => this.fg("accent", t);
    const fit = (l: string): string => {
      const t = visibleWidth(l) > inner ? truncateToWidth(l, inner, "") : l;
      return t + " ".repeat(Math.max(0, inner - visibleWidth(t)));
    };
    return [
      b(`╭${"─".repeat(inner)}╮`),
      ...this.content.render(inner).map((l: string) => `${b("│")}${fit(l)}${b("│")}`),
      b(`╰${"─".repeat(inner)}╯`),
    ];
  }

  invalidate(): void {
    this.content.invalidate();
  }
}

// ---------- model ----------

const parseNdjson = <T>(s: string): T[] =>
  s
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return [];
      }
    });

const RANK: Record<string, number> = { auth: 0, untrusted: 1, error: 2, unknown: 3, pending: 3, ok: 4, disabled: 5 };

const stateLabel = (r: ServerRow): string =>
  ({
    ok: `connected · ${r.tools} tools`,
    auth: "needs sign-in",
    untrusted: "untrusted project server",
    error: "error",
    unknown: "not connected yet",
    disabled: "disabled",
  })[r.status] ?? r.status;

const firstLine = (s: string | undefined, max = 160): string => {
  const l = (s ?? "").split("\n")[0].trim();
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

/** Pull a readable error out of coz's stderr (`coz: …` + `hint: …`). */
const cozError = (r: Exec): string =>
  r.stderr
    .split("\n")
    .filter((l) => /^(coz|hint):/.test(l))
    .map((l) => l.replace(/^coz: /, ""))
    .join("\n") || firstLine(r.stderr) || `exit ${r.code}`;

// ---------- flows ----------

export async function showPanel(ctx: ExtensionContext, deps: PanelDeps, initial: ServerRow[]): Promise<void> {
  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    const view = new PanelView(tui as Tui, theme as unknown as Theme, keybindings as Keys);
    void manage(view, deps, initial).then(
      () => done(),
      (e) => {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
        done();
      },
    );
    return view;
  }, POPUP);
  await deps.onChanged();
}

async function manage(view: PanelView, deps: PanelDeps, initial: ServerRow[]): Promise<void> {
  let rows = initial;
  let refreshing = false;
  const listeners = new Set<() => void>();
  const notify = (): void => listeners.forEach((f) => f());
  const subscribe = (f: () => void) => (listeners.add(f), () => listeners.delete(f));

  /** Connect to every active server in the background and update the list as results arrive. */
  const refresh = async (): Promise<void> => {
    refreshing = true;
    notify();
    const r = await deps.run(["ls", "--ndjson", "--all"], 60_000).catch(() => undefined);
    if (r?.code === 0) rows = parseNdjson<ServerRow>(r.stdout);
    refreshing = false;
    notify();
  };
  void refresh();

  let last: string | undefined;
  for (;;) {
    const choice = await view.menu(
      () => ({
        title: "Context Zero servers",
        details: refreshing ? "checking connections…" : undefined,
        items: [...rows]
          .sort((a, b) => (RANK[a.status] ?? 3) - (RANK[b.status] ?? 3) || a.name.localeCompare(b.name))
          .map((r) => ({ value: r.name, label: r.name, description: `${stateLabel(r)} · ${r.scope}` })),
        selected: last,
        empty: "No MCP servers configured. Add them to ~/.config/mcp/mcp.json, ~/.config/coz/servers.json, or a project .mcp.json.",
        confirmLabel: "manage",
        cancelLabel: "close",
      }),
      subscribe,
    );
    if (!choice) return;
    last = choice;
    await serverMenu(view, deps, choice, () => rows.find((r) => r.name === choice), refresh, subscribe);
  }
}

async function serverMenu(
  view: PanelView,
  deps: PanelDeps,
  name: string,
  current: () => ServerRow | undefined,
  refresh: () => Promise<void>,
  subscribe: (f: () => void) => () => void,
): Promise<void> {
  let error: string | undefined;
  let last: string | undefined;
  for (;;) {
    const choice = await view.menu(() => {
      const r = current();
      if (!r) return { title: name, items: [], empty: "This server is no longer configured.", confirmLabel: "", cancelLabel: "back" };
      const items: SelectItem[] = [];
      if (r.status === "untrusted") items.push({ value: "trust", label: "Trust", description: "allow this project server to run" });
      if (r.auth === "signed-out" || (r.status === "auth" && r.auth !== "none")) items.push({ value: "signin", label: "Sign in", description: "opens the browser" });
      if (r.status === "ok") items.push({ value: "tools", label: "Tools", description: `${r.tools} offered` });
      if (r.status !== "untrusted" && r.status !== "disabled") items.push({ value: "reconnect", label: "Reconnect" });
      if (r.auth === "signed-in") items.push({ value: "signout", label: "Sign out", description: "deletes the stored credentials" });
      const saved = "saved in ~/.config/coz/overrides.json";
      if (r.enabled === false) {
        items.push({ value: "enable", label: "Enable", description: `everywhere · ${saved}` });
        items.push({ value: "enable-project", label: "Enable in this project", description: deps.projectRoot });
      } else {
        items.push({ value: "disable", label: "Disable", description: `everywhere · ${saved}` });
        items.push({ value: "disable-project", label: "Disable in this project", description: deps.projectRoot });
      }
      const details = [
        `${stateLabel(r)} · ${r.kind} · ${r.scope}`,
        r.display ? `${r.kind === "http" ? "url" : "command"}: ${r.display}` : undefined,
        `source: ${r.source}`,
        r.description ? firstLine(r.description) : undefined,
        r.status === "error" && r.error ? `last error: ${firstLine(r.error)}` : undefined,
        r.enabledBy === "project" ? `${r.enabled ? "enabled" : "disabled"} in this project by a coz override` : undefined,
        r.enabledBy === "global" ? `${r.enabled ? "enabled" : "disabled"} everywhere by a coz override` : undefined,
        r.status === "auth" && r.auth === "none" ? "This server runs its own sign-in (e.g. mcp-remote); Reconnect to retry it." : undefined,
      ].filter(Boolean);
      return { title: `Server ${name}`, details: details.join("\n"), error, items, selected: last, confirmLabel: "select", cancelLabel: "back" };
    }, subscribe);
    if (!choice) return;
    last = choice;
    error = undefined;
    if (choice === "trust") {
      deps.trust([name]);
      await refresh();
    } else if (choice === "signin") {
      error = await signIn(view, deps, name);
      await refresh();
    } else if (choice === "signout") {
      const r = await deps.run(["auth", "logout", name]);
      if (r.code !== 0) error = cozError(r);
      await refresh();
    } else if (choice === "reconnect") {
      view.status(`Reconnecting ${name}`, "Connecting…");
      const r = await deps.run(["refresh", name], 60_000);
      if (r.code !== 0 || !/\bok\b/.test(r.stdout)) error = firstLine(r.stdout.replace(/^\S+\s+/, "")) || cozError(r);
      await refresh();
    } else if (/^(en|dis)able(-project)?$/.test(choice)) {
      const r = await deps.run([choice.startsWith("en") ? "enable" : "disable", name, ...(choice.endsWith("-project") ? ["--project"] : [])]);
      if (r.code !== 0) error = cozError(r);
      await refresh();
    } else if (choice === "tools") {
      error = await toolBrowser(view, deps, name);
    }
  }
}

async function toolBrowser(view: PanelView, deps: PanelDeps, server: string): Promise<string | undefined> {
  const r = await deps.run(["ls", server, "--ndjson", "--all"], 30_000);
  if (r.code !== 0) return cozError(r);
  const tools = parseNdjson<ToolRow>(r.stdout);
  let last: string | undefined;
  for (;;) {
    const choice = await view.menu(() => ({
      title: `Tools of ${server}`,
      details: "ro = read-only · rw = writes · rw! = destructive. The agent finds these with `coz search`.",
      items: tools.map((t) => ({ value: t.id, label: t.name, description: `${t.flag.padEnd(3)} ${t.summary}` })),
      selected: last,
      empty: "The server offers no tools.",
      confirmLabel: "details",
      cancelLabel: "back",
    }));
    if (!choice) return undefined;
    last = choice;
    const info = await deps.run(["info", choice, "--offline"], 10_000);
    await view.text(choice, info.code === 0 ? info.stdout.trimEnd() : cozError(info));
  }
}

/** Runs `coz auth login` as a child process; shows the URL it prints; esc cancels. Returns an error, if any. */
function signIn(view: PanelView, deps: PanelDeps, name: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const title = `Sign in to ${name}`;
    const child = spawn(deps.bin, ["auth", "login", name], {
      cwd: deps.cwd,
      env: { ...process.env, COZ_LOGIN_URL_LINE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let cancelled = false;
    const cancel = (): void => {
      cancelled = true;
      child.kill("SIGTERM");
    };
    view.status(title, "Starting sign-in…", cancel);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      const url = stderr.match(/^COZ_AUTH_URL (\S+)$/m)?.[1];
      if (url) view.status(title, `Approve access in your browser. If it did not open, visit:\n\n${url}\n\nWaiting for the browser to redirect back…`, cancel);
    });
    child.on("error", (e) => resolve(e.message));
    child.on("close", (code) => {
      if (cancelled) return resolve("sign-in cancelled");
      if (code === 0) return resolve(/listing tools failed/.test(stdout) ? firstLine(stdout) : undefined);
      resolve(cozError({ stdout, stderr: stderr.replace(/^COZ_AUTH_URL .*$/m, ""), code: code ?? 1 }));
    });
  });
}
