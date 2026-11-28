import { execFile, spawn, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer as createNetServer } from "node:net";
import { randomBytes } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const herePosix = here.replace(/\\/g, "/");
export const VERSION = JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version;

// How this copy was installed decides whether it can update itself. Shared by
// the CLI and the server so the paths are classified in exactly one place.
export function installKind() {
  if (herePosix.includes("/.forge-delegate/pkg/")) return "launcher";
  if (herePosix.includes("/.npm/_npx/") || herePosix.includes("node_modules/forge-delegate")) return "package";
  return "checkout";
}

// Every delegation (inline and background) writes its raw event stream here, so
// `forge-delegate watch` can follow a run's reasoning live.
export const RUNS_DIR = join(homedir(), ".forge-delegate", "runs");

export const OPENCODE_TIMEOUT = Number(process.env.FORGE_OPENCODE_TIMEOUT ?? 900_000);

// forge-delegate targets opencode v2+. v2 removed the `--dir` and `--variant`
// flags from `run` — and treats an unknown flag as a help request, exiting 0 —
// so an older binary fails silently. Detecting the version is the only way to
// tell the user instead of returning empty results.
export function parseOpencodeVersion(text) {
  const m = String(text ?? "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], raw: m[0] };
}

export function detectOpencode() {
  return new Promise((resolve) => {
    execFile("opencode", ["--version"], { timeout: 10_000 }, (err, stdout, stderr) => {
      if (err) return resolve({ found: false, version: null, supported: false });
      const version = parseOpencodeVersion(`${stdout}\n${stderr}`);
      resolve({ found: true, version, supported: Boolean(version) && version.major >= 2 });
    });
  });
}

// The startup warning on stderr is easy for an MCP client to swallow, and a v1
// binary does not fail loudly: `run` reads the v2 flags as a help request and
// exits 0. Check once per process, then refuse to spawn instead of returning
// "(no output)" and letting it look like the model had nothing to say.
let opencodeGate;
function requireOpencodeV2() {
  opencodeGate ??= detectOpencode();
  return opencodeGate.then((oc) => {
    if (!oc.found)
      throw new Error("opencode not found on PATH — install it from https://opencode.ai");
    if (!oc.supported)
      throw new Error(
        `opencode ${oc.version?.raw ?? "(unknown version)"} is too old — forge-delegate requires opencode 2 or newer ` +
          `(v2 removed the CLI flags it uses). Run: opencode upgrade`
      );
    return oc;
  });
}

const CONFIG_DIR = join(homedir(), ".forge-delegate");
const AUTH_PATH = join(homedir(), ".local/share/opencode/auth.json");
const OPENCODE_CONFIG_PATH = join(homedir(), ".config/opencode/opencode.json");
const CATALOG_CACHE = join(CONFIG_DIR, "models-dev.json");
const CATALOG_TTL = 24 * 3600 * 1000;
const OLLAMA_BASE = process.env.OLLAMA_URL ?? "http://localhost:11434";

function execFileText(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

// opencode v2 moved credentials into its own store; auth.json is frozen at
// whatever v1 last wrote there. Reading the file on v2 therefore hands back
// stale keys, which surface as 401s that look like the user's fault. Ask v2
// for its credentials instead, and fall back to the file on v1 (where the
// `auth export` command does not exist).
export async function loadOpencodeAuth() {
  try {
    const entries = JSON.parse(await execFileText("opencode", ["auth", "export"]));
    if (Array.isArray(entries)) {
      const auth = {};
      for (const e of entries) {
        if (e?.integrationID && e?.value?.type === "key" && e.value.key)
          auth[e.integrationID] = { type: "api", key: e.value.key };
      }
      return auth;
    }
  } catch {}
  try {
    return JSON.parse(readFileSync(AUTH_PATH, "utf8"));
  } catch {
    return {};
  }
}

// Every model this opencode can run, as provider/model: free opencode/* ones
// plus everything from the providers the user has logged into.
export async function listOpencodeModels() {
  const out = await execFileText("opencode", ["models"]);
  return out.split("\n").map((s) => s.trim()).filter((s) => /^[^\s/]+\/\S+$/.test(s));
}

async function loadCatalog() {
  try {
    const cached = JSON.parse(readFileSync(CATALOG_CACHE, "utf8"));
    if (Date.now() - cached.fetchedAt < CATALOG_TTL && cached.data) return cached.data;
  } catch {}
  const res = await fetch("https://models.dev/api.json");
  if (!res.ok) throw new Error(`models.dev ${res.status}`);
  const data = await res.json();
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CATALOG_CACHE, JSON.stringify({ fetchedAt: Date.now(), data }));
  } catch {}
  return data;
}

export function logUsage(entry) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    appendFileSync(join(CONFIG_DIR, "usage.jsonl"), JSON.stringify({ ts: Date.now(), ...entry }) + "\n");
  } catch {}
}

const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export function defaultConfig() {
  return {
    defaultModel: null,
    defaultAgent: null,
    defaultVariant: null,
    autoApprove: true,
    timeoutMs: Number(process.env.FORGE_OPENCODE_TIMEOUT ?? 900_000),
    defaultDirectory: null,
    profiles: {},
    reportStyle: "End with a final report of at most 15 lines: files changed, tests added, checks run and their result, open points.",
  };
}

export function loadConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return { ...defaultConfig(), ...raw, profiles: raw.profiles ?? {} };
  } catch {
    return defaultConfig();
  }
}

export function saveConfig(patch = {}) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const next = { ...loadConfig(), ...patch };
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n");
  return next;
}

export function configPath() {
  return CONFIG_PATH;
}

// Merge a single call's options with the active profile (if any) and config defaults.
export function resolveConfig(overrides = {}) {
  const cfg = loadConfig();
  const profile = overrides.profile ? cfg.profiles?.[overrides.profile] ?? {} : {};
  const o = { ...profile, ...overrides };
  return {
    model: o.model ?? cfg.defaultModel ?? null,
    agent: o.agent ?? cfg.defaultAgent ?? null,
    variant: o.variant ?? cfg.defaultVariant ?? null,
    autoApprove: o.autoApprove ?? cfg.autoApprove,
    timeoutMs: o.timeoutMs ?? cfg.timeoutMs,
    directory: o.directory ?? cfg.defaultDirectory ?? null,
    reportStyle: o.reportStyle ?? cfg.reportStyle ?? null,
  };
}

// opencode v2 selects the run directory via the child's cwd (there is no `--dir`)
// and the reasoning variant inline as `provider/model#variant` (there is no
// `--variant`). Passing the old flags makes `run` print its help and exit 0 —
// a silent no-op, so do not reintroduce them.
export function opencodeArgs(model, prompt, { files, sessionId, variant, agent, autoApprove, server } = {}) {
  // --thinking makes the JSON stream include "reasoning" events.
  const args = ["run", "--format", "json", "--thinking"];
  if (server) args.push("--server", server);
  if (autoApprove) args.push("--auto");
  if (sessionId) args.push("-s", sessionId);
  if (agent) args.push("--agent", agent);
  const ref = variant && !model.includes("#") ? `${model}#${variant}` : model;
  args.push("-m", ref);
  for (const f of files ?? []) args.push("-f", f);
  args.push(prompt);
  return args;
}

// Variant (reasoning effort) names come from the model catalog's
// `reasoning_options`. opencode v2 no longer exposes them over the server API.
export async function pickVariant(model) {
  if (model.includes("#") || model.startsWith("ollama:")) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  const provider = model.slice(0, slash);
  const id = model.slice(slash + 1);
  let catalog;
  try {
    catalog = await loadCatalog();
  } catch {
    return undefined;
  }
  const options = catalog?.[provider]?.models?.[id]?.reasoning_options;
  const effort = Array.isArray(options) ? options.find((o) => o?.type === "effort") : null;
  const list = effort?.values;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list.length === 1 ? list[0] : list[list.length - 2];
}

// opencode reports cached input apart from input, so a total has to add them back.
function sumTokens(t) {
  return (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
}

// Split tokens into fresh (input+output+reasoning) and cached (cache.read+cache.write).
export function splitTokens(t) {
  const fresh = (t.input ?? 0) + (t.output ?? 0) + (t.reasoning ?? 0);
  const cached = (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
  return { fresh, cached };
}

// One-line human summary of a stream event, or null for bookkeeping events.
// `max` truncates long reasoning/text (0 = no limit).
export function describeEvent(ev, max = 0) {
  const clip = (t) => {
    t = String(t ?? "").trim();
    return max && t.length > max ? t.slice(0, max - 1) + "…" : t;
  };
  if (ev.type === "reasoning" && ev.part?.text?.trim()) return `💭 ${clip(ev.part.text)}`;
  if (ev.type === "text" && ev.part?.text?.trim()) return `💬 ${clip(ev.part.text)}`;
  if (ev.type === "tool_use" && ev.part?.tool) {
    const i = ev.part.state?.input ?? {};
    const arg = i.command ?? i.filePath ?? i.path ?? i.pattern ?? i.url ?? i.description ?? "";
    const failed = ev.part.state?.status === "error" ? " ✗" : "";
    return `🔧 ${ev.part.tool}${arg ? " " + clip(String(arg).split("\n")[0]) : ""}${failed}`;
  }
  if (ev.type === "fallback") return `↻ fell back to ${ev.model}`;
  if (ev.type === "retry") return `⚠ retry ${ev.attempt ?? ""}: ${clip(String(ev.error?.message ?? "provider error").split(". ")[0])}`;
  if (ev.type === "error") return `⚠ ${clip(ev.error?.data?.message ?? ev.error?.message ?? JSON.stringify(ev.error ?? ev))}`;
  return null;
}

// The last `n` described events of a raw log, as a compact activity trail.
export function activityTrail(stdout, n = 12, max = 200) {
  const lines = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const d = describeEvent(JSON.parse(line), max);
      if (d) lines.push(d);
    } catch {}
  }
  return lines.slice(-n);
}

export function parseEvents(stdout) {
  let text = "";
  let sessionId = null;
  let fresh = 0;
  let cached = 0;
  let error = null;
  let retried = null; // a run that ends on a retry with no answer failed too
  const textParts = [];
  let lastToolUseIdx = -1;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (!sessionId && ev.sessionID) sessionId = ev.sessionID;
      if (ev.type === "text" && ev.part?.text) {
        textParts.push(ev.part.text);
        text += (text ? "\n" : "") + ev.part.text;
      }
      if (ev.type === "tool_use") {
        lastToolUseIdx = textParts.length - 1;
      }
      if (ev.type === "step_finish" && ev.part?.tokens) {
        const { fresh: f, cached: c } = splitTokens(ev.part.tokens);
        fresh += f;
        cached += c;
      }
      if (ev.type === "error") error = String(ev.error?.data?.message ?? ev.error?.message ?? "provider error");
      if (ev.type === "retry") retried = String(ev.error?.message ?? "rate limited");
    } catch {}
  }
  // final = text after last tool_use, or all text if no tool_use
  const final = (lastToolUseIdx >= 0 && lastToolUseIdx + 1 < textParts.length
    ? textParts.slice(lastToolUseIdx + 1).join("\n")
    : text
  ).trim();
  const tokens = fresh + cached;
  return { text: text.trim(), final, sessionId, tokens, fresh, cached, error: error ?? (text.trim() ? null : retried) };
}

// The run's JSON stream only reports steps that end in a tool call, so the final
// answer (and a run that never calls a tool) is missing from it. The exported
// session has every assistant message with its tokens and cost; count the ones
// created since `since` so a continued session leaves out earlier turns.
export async function sessionUsage(sessionId, since = 0) {
  try {
    const out = await execFileText("opencode", ["session", "export", sessionId], { maxBuffer: 256 * 1024 * 1024 });
    let fresh = 0;
    let cached = 0;
    let cost = 0;
    for (const m of JSON.parse(out).messages ?? []) {
      if (m.type !== "assistant" || (m.time?.created ?? 0) < since) continue;
      if (m.tokens) {
        const { fresh: f, cached: c } = splitTokens(m.tokens);
        fresh += f;
        cached += c;
      }
      cost += m.cost ?? 0;
    }
    return { tokens: fresh + cached, fresh, cached, cost };
  } catch {
    return null;
  }
}

// ── Private live server ──────────────────────────────────────────────────────
// `opencode run --format json` reports a reasoning part only once it is whole.
// The server's event stream (/api/event) carries it token by token, so inline
// runs are pointed at a private `opencode serve` whose password this process
// makes up itself (never the shared service's stored one). Its deltas are turned
// into `reasoning_delta` / `text_delta` lines in the run's log. Set FORGE_LIVE=0
// to turn it off; any failure falls back to the shared service silently.
let liveServer = null;

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

// Maps a server event to a log line, or null to drop it.
function liveLine(ev) {
  const d = ev.data ?? {};
  const text = d.delta ?? d.text ?? d.content ?? "";
  if (ev.type === "session.reasoning.delta" && text) return { type: "reasoning_delta", sessionID: d.sessionID, part: { text } };
  if (ev.type === "session.text.delta" && text) return { type: "text_delta", sessionID: d.sessionID, part: { text } };
  if (ev.type === "session.reasoning.started") return { type: "reasoning_start", sessionID: d.sessionID };
  return null;
}

async function startLiveServer() {
  const password = randomBytes(24).toString("base64url");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
    stdio: "ignore",
    windowsHide: true,
  });
  const kill = () => {
    try {
      child.kill();
    } catch {}
  };
  process.once("exit", kill);
  const auth = { Authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") };
  const listeners = new Map(); // sessionID -> fn
  const backlog = new Map(); // sessionID -> recent lines seen before anyone subscribed
  let res = null;
  for (let i = 0; i < 60 && !res; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const r = await fetch(`${url}/api/event`, { headers: auth });
      if (r.ok) res = r;
    } catch {}
  }
  if (!res) {
    kill();
    return null;
  }
  const server = {
    url,
    password,
    // Killing `opencode run` leaves the session executing on the server (a
    // rate-limit retry keeps waiting there); interrupt it so it can be continued.
    async interrupt(sessionID) {
      try {
        const r = await fetch(`${url}/api/session/${encodeURIComponent(sessionID)}/interrupt`, {
          method: "POST",
          headers: auth,
          signal: AbortSignal.timeout(5000),
        });
        return r.ok;
      } catch {
        return false;
      }
    },
    subscribe(sessionID, fn) {
      listeners.set(sessionID, fn);
      for (const line of backlog.get(sessionID) ?? []) fn(line);
      backlog.delete(sessionID);
      return () => listeners.delete(sessionID);
    },
  };
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          let line;
          try {
            line = liveLine(JSON.parse(data));
          } catch {
            continue;
          }
          if (!line?.sessionID) continue;
          const fn = listeners.get(line.sessionID);
          if (fn) fn(line);
          else {
            const list = backlog.get(line.sessionID) ?? [];
            list.push(line);
            backlog.set(line.sessionID, list.slice(-500));
            if (backlog.size > 20) backlog.delete(backlog.keys().next().value);
          }
        }
      }
    } catch {}
    // Stream gone: drop the server so the next run starts a fresh one.
    if (liveServer?.server === server) liveServer = null;
    kill();
  })();
  child.once("exit", () => {
    if (liveServer?.server === server) liveServer = null;
  });
  return server;
}

export async function ensureLiveServer() {
  if (process.env.FORGE_LIVE === "0") return null;
  if (!liveServer) {
    const entry = { server: null, ready: null };
    entry.ready = startLiveServer()
      .catch(() => null)
      .then((s) => {
        entry.server = s;
        if (!s && liveServer === entry) liveServer = null;
        return s;
      });
    liveServer = entry;
  }
  return liveServer.ready;
}

export async function opencodeRun(model, prompt, opts = {}) {
  await requireOpencodeV2();
  const started = Date.now();
  const variant = opts.variant ?? (await pickVariant(model));
  const timeoutMs = opts.timeoutMs ?? OPENCODE_TIMEOUT;
  const cwd = opts.directory ?? process.cwd();
  // opencode v2 picks the project from the PWD environment variable, not from the
  // child's cwd — so a delegation with `directory` set would otherwise run against
  // the server's directory while looking like it honoured the option.
  const env = opts.directory ? { ...process.env, PWD: opts.directory } : { ...process.env };
  // Inline runs go through forge-delegate's private server when it is up, so
  // reasoning and text stream token by token; otherwise the shared service.
  const live = await ensureLiveServer();
  if (live) env.OPENCODE_PASSWORD = env.OPENCODE_SERVER_PASSWORD = live.password;
  mkdirSync(RUNS_DIR, { recursive: true });
  // A fallback run passes the failed run's logPath, so a viewer sees one stream.
  const logPath =
    opts.logPath ?? join(RUNS_DIR, `inline_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.log`);
  const stdout = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("opencode", opencodeArgs(model, prompt, { ...opts, variant, server: live?.url }), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let errOut = "";
    let pending = "";
    let unsubscribe = null;
    let failing = false; // set once a fast-fail starts, so the exit handler does not resolve
    // Whole lines only, so stream lines and live delta lines never interleave mid-line.
    const emit = (ev) => {
      try {
        appendFileSync(logPath, JSON.stringify(ev) + "\n");
      } catch {}
      try {
        opts.onEvent?.(ev);
      } catch {}
    };
    // First line names the task, so a viewer (the forge-live mod) can tell this
    // run's log from another session's running at the same time.
    try {
      const head = opts.logPath
        ? { type: "fallback", model, started }
        : { type: "forge_meta", task: String(prompt).slice(0, 300), started };
      appendFileSync(logPath, JSON.stringify(head) + "\n");
      if (opts.logPath) opts.onEvent?.(head);
    } catch {}
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`opencode timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      out += d;
      pending += d;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (!unsubscribe && live && ev.sessionID) unsubscribe = live.subscribe(ev.sessionID, emit);
        emit(ev);
        // A retry scheduled minutes away, or a third retry (a non-transient error
        // retried at short intervals), would leave the call hanging: fail now,
        // with the reason, so the caller can pick another model.
        const waitMs = ev.nextRetryAt ? ev.nextRetryAt - Date.now() : 0;
        if (ev.type === "retry" && (waitMs > 60_000 || (ev.attempt ?? 0) >= 3)) {
          clearTimeout(timer);
          failing = true;
          child.kill("SIGKILL");
          let why = String(ev.error?.message ?? "rate limited").split(". Add ")[0];
          if (why.length > 160) why = why.slice(0, 159) + "…";
          const when = waitMs > 60_000 ? `next retry in ${Math.round(waitMs / 60000)} min` : `retry ${ev.attempt}`;
          const err = new Error(
            `${model} is unavailable (${why}; ${when}). ` +
              "Pick another ready model with model_status, or use freellmapi/auto. Any files the agent already changed stay changed."
          );
          err.isProviderFailure = true;
          err.logPath = logPath;
          // Only a session stopped on the server can be continued; otherwise a
          // follow-up message would queue behind the waiting retry.
          const stop = live && ev.sessionID ? live.interrupt(ev.sessionID) : Promise.resolve(false);
          stop.then((ok) => {
            err.sessionId = ok ? ev.sessionID : null;
            rejectPromise(err);
          });
          return;
        }
      }
    });
    child.on("exit", () => unsubscribe?.());
    child.stderr.on("data", (d) => (errOut += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      rejectPromise(e);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (failing) return;
      if (code === 0 || out.trim()) resolvePromise(out);
      else rejectPromise(new Error(`opencode exited ${code}: ${errOut.slice(-500) || "no output"}`));
    });
  });
  const { text, sessionId, tokens, error } = parseEvents(stdout);
  // A provider error with no answer is a failure, not an empty success.
  if (error && !text) {
    const err = new Error(
      `${model} failed: ${error.split(". The catalog")[0]}. ` +
        "Pick another ready model with model_status, or use freellmapi/auto." +
        (sessionId ? ` (session ${sessionId})` : "")
    );
    err.isProviderFailure = true;
    err.logPath = logPath;
    err.sessionId = sessionId;
    throw err;
  }
  const usage = sessionId ? await sessionUsage(sessionId, started) : null;
  return {
    text: text || "(no output)",
    sessionId,
    tokens: usage?.tokens ?? tokens,
    cost: usage?.cost ?? null,
    ms: Date.now() - started,
  };
}

export async function callDirect(baseUrl, model, messages, apiKey, extraBody = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ model, messages, ...extraBody }),
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices[0].message.content;
}

export async function listAuthDirectProviders() {
  const auth = await loadOpencodeAuth();
  let catalog = {};
  try {
    catalog = await loadCatalog();
  } catch {}
  return Object.entries(auth)
    .filter(([, v]) => v?.key)
    .map(([name]) => ({
      name,
      models: Object.keys(catalog[name]?.models ?? {}).slice(0, 10),
      baseUrl: catalog[name]?.api ?? "(unknown)",
    }));
}

// Custom providers defined in opencode.json (npm @ai-sdk/openai-compatible + baseURL)
function loadOpencodeConfigProviders() {
  try {
    const cfg = JSON.parse(readFileSync(OPENCODE_CONFIG_PATH, "utf8"));
    const out = {};
    for (const [name, p] of Object.entries(cfg.provider ?? {})) {
      const baseUrl = p?.options?.baseURL;
      if (!baseUrl || (p.npm && p.npm !== "@ai-sdk/openai-compatible")) continue;
      const models = {};
      for (const [id, m] of Object.entries(p.models ?? {})) {
        models[id] = m?.options ?? {};
      }
      out[name.toLowerCase()] = { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey: p.options?.apiKey, models };
    }
    return out;
  } catch {
    return {};
  }
}

// opencode.json values may be `{file:path}` or `{env:NAME}` references; resolve
// them the way opencode does, so a key kept in a file is usable here too.
function resolveConfigValue(v) {
  if (typeof v !== "string") return v;
  const file = v.match(/^\{file:(.+)\}$/);
  if (file) {
    try {
      return readFileSync(file[1].replace(/^~(?=[\\/])/, homedir()), "utf8").trim();
    } catch {
      return undefined;
    }
  }
  const env = v.match(/^\{env:(.+)\}$/);
  return env ? process.env[env[1]] : v;
}

// Models, provider health and remaining daily quota from a FreeLLMAPI gateway
// configured in opencode.json (provider "freellmapi"), so the caller can pick a
// model knowingly instead of leaving it to the gateway's router.
export async function freellmapiStatus() {
  const p = loadOpencodeConfigProviders().freellmapi;
  if (!p) return null;
  const key = resolveConfigValue(p.apiKey);
  const base = p.baseUrl.replace(/\/v1$/, "") + "/v1";
  const get = async (path) => {
    const res = await fetch(`${base}${path}`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
  };
  const [models, providers, forecast] = await Promise.all([
    get("/models"),
    get("/providers").catch(() => null),
    get("/quota-forecast").catch(() => null),
  ]);
  return { models: models?.data ?? [], providers, forecast };
}

async function ollamaModels() {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models ?? []).map((m) => m.name);
  } catch {
    return [];
  }
}

export async function listLocalProviders() {
  const ollama = await ollamaModels();
  const config = loadOpencodeConfigProviders();
  return { ollama, config };
}

async function runOllama(model, prompt) {
  const res = await fetch(`${OLLAMA_BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices[0].message.content;
}

export async function runAuthDirect(model, prompt) {
  const slashIdx = model.indexOf("/");
  if (slashIdx <= 0) throw new Error(`expected provider/model format, got '${model}'`);
  const prov = model.slice(0, slashIdx);
  const id = model.slice(slashIdx + 1);
  const auth = await loadOpencodeAuth();
  if (!auth[prov]?.key) {
    // opencode's own free tier rejects direct HTTP ("can only be used from within
    // OpenCode"), so these models are reachable only through the CLI.
    if (prov === "opencode" || prov === "opencode-go")
      throw new Error(
        `'${model}' is hosted by opencode, whose free tier only works from inside opencode — ` +
          `ask_model cannot call it directly. Use the delegate tool instead, or prefix the model ` +
          `with 'opencode:' to route it through the CLI.`
      );
    throw new Error(`no opencode login for '${prov}' — run: opencode auth login ${prov}`);
  }
  const catalog = await loadCatalog();
  const info = catalog[prov];
  if (!info?.api || info.npm !== "@ai-sdk/openai-compatible")
    throw new Error(`provider '${prov}' is not OpenAI-compatible for direct calls — use 'opencode:${prov}/${id}' instead`);
  const text = await callDirect(info.api, id, [{ role: "user", content: prompt }], auth[prov].key);
  return { text, tokens: null, backend: `opencode-auth:${prov}` };
}

// changedSince: given two Maps of repoPath -> Set<porcelainLine>, return sorted array
// of "repoPath: porcelainLine" for lines in after but not in before.
export function changedSince(before, after) {
  const result = [];
  for (const [repoPath, afterLines] of after) {
    const beforeLines = before.get(repoPath) ?? new Set();
    for (const line of afterLines) {
      if (!beforeLines.has(line)) {
        result.push(`${repoPath}: ${line}`);
      }
    }
  }
  return result.sort();
}

// gitSnapshot: find git repos at dir and below up to depth 3, run git status --porcelain in each.
// Returns Map<repoPath relative to dir, Set<porcelainLine>>. Keys use "/" separators.
// Errors ignored -> empty set. Returns empty Map when nothing found.
export function gitSnapshot(dir) {
  const result = new Map();
  const visited = new Set();

  function scan(currentDir, depth) {
    if (depth > 3) return;
    const realCurrentDir = resolve(currentDir);
    if (visited.has(realCurrentDir)) return;
    visited.add(realCurrentDir);

    // Check if this is a git repo
    const gitDir = join(currentDir, ".git");
    let isRepo = false;
    try {
      const st = statSync(gitDir);
      isRepo = st.isDirectory() || st.isFile(); // file for worktrees/submodules
    } catch {}

    if (isRepo) {
      const rel = relative(dir, currentDir);
      const key = rel === "" ? "." : rel.replace(/\\/g, "/");
      let lines = new Set();
      try {
        const out = execFileSync("git", ["status", "--porcelain"], {
          cwd: currentDir,
          timeout: 20_000,
          maxBuffer: 1024 * 1024,
          encoding: "utf8",
        });
        for (const line of out.split("\n")) {
          const trimmed = line.trim();
          if (trimmed) lines.add(trimmed);
        }
      } catch {}
      result.set(key, lines);
    }

    // Recurse into subdirectories
    if (depth < 3) {
      try {
        for (const entry of readdirSync(currentDir)) {
          if (entry === "node_modules" || entry.startsWith(".")) continue;
          const full = join(currentDir, entry);
          const st = statSync(full);
          if (st.isDirectory()) scan(full, depth + 1);
        }
      } catch {}
    }
  }

  scan(dir, 0);
  return result;
}

export async function runOne(model, prompt) {
  if (model.startsWith("opencode:")) {
    const r = await opencodeRun(model.slice("opencode:".length), prompt);
    return { text: r.text, tokens: r.tokens, cost: r.cost, backend: "opencode" };
  }

  if (model.startsWith("ollama:") || model.startsWith("local:") || model.startsWith("ollama/")) {
    const id = model.replace(/^(ollama:|local:|ollama\/)/, "");
    const text = await runOllama(id, prompt);
    return { text, tokens: null, backend: "ollama" };
  }

  // provider/model → opencode auth (catalog) or opencode.json custom providers
  const slashIdx = model.indexOf("/");
  if (slashIdx > 0) {
    const prov = model.slice(0, slashIdx).toLowerCase();
    const id = model.slice(slashIdx + 1);
    const custom = loadOpencodeConfigProviders()[prov];
    if (custom) {
      const extra = custom.models[id] ?? {};
      const text = await callDirect(custom.baseUrl, id, [{ role: "user", content: prompt }], custom.apiKey, extra);
      return { text, tokens: null, backend: `config:${prov}` };
    }
    return runAuthDirect(model, prompt);
  }

  throw new Error(`unknown model '${model}' — see list_models`);
}

