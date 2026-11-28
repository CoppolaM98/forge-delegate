import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, writeFileSync, readFileSync, existsSync, openSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import {
  logUsage,
  opencodeRun,
  runOne,
  opencodeArgs,
  parseEvents,
  describeEvent,
  activityTrail,
  RUNS_DIR,
  sessionUsage,
  pickVariant,
  detectOpencode,
  listAuthDirectProviders,
  listLocalProviders,
  freellmapiStatus,
  loadConfig,
  saveConfig,
  configPath,
  resolveConfig,
  installKind,
  VERSION,
  gitSnapshot,
  changedSince,
} from "./lib.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const INSTALL_KIND = installKind();
const INSTALL_LABEL =
  INSTALL_KIND === "launcher"
    ? "launcher (automatic updates)"
    : INSTALL_KIND === "package"
      ? "npx/package (manual updates)"
      : "checkout";

// The installed skill is a file on disk that only `setup` rewrites, so a published
// skill change goes unnoticed. Compare the two and say so, rather than running
// stale in silence.
function skillStatus() {
  const src = join(here, "skills", "delegate-work", "SKILL.md");
  if (!existsSync(src)) return null;
  const dests = [
    join(homedir(), ".claude", "skills", "delegate-work", "SKILL.md"),
    join(process.cwd(), ".claude", "skills", "delegate-work", "SKILL.md"),
  ];
  const installed = dests.filter(existsSync);
  if (!installed.length) return { state: "missing", detail: "not installed" };
  const want = readFileSync(src, "utf8");
  const stale = installed.filter((d) => readFileSync(d, "utf8") !== want);
  return stale.length
    ? { state: "stale", detail: `out of date: ${stale.join(", ")}` }
    : { state: "ok", detail: "up to date" };
}

const SKILL_STATUS = skillStatus();
if (SKILL_STATUS && SKILL_STATUS.state !== "ok") {
  // stderr only — stdout is the JSON-RPC channel.
  process.stderr.write(
    `forge-delegate: delegate-work skill ${SKILL_STATUS.detail}. Run: npx -y forge-delegate setup\n`
  );
}

// Same channel rule. Non-blocking so a slow or missing `opencode` can never delay
// the MCP handshake; if the binary is absent or pre-v2 the user hears about it
// instead of getting silent empty delegations later.
detectOpencode()
  .then((oc) => {
    if (!oc.found) {
      process.stderr.write(
        "forge-delegate: opencode not found on PATH — delegations will fail. Install: https://opencode.ai\n"
      );
    } else if (!oc.supported) {
      process.stderr.write(
        `forge-delegate: opencode ${oc.version?.raw ?? "(unknown version)"} is too old — requires opencode 2 or newer ` +
          `(v2 removed the CLI flags forge-delegate uses). Run: opencode upgrade\n`
      );
    }
  })
  .catch(() => {});

const INSTRUCTIONS = `forge-delegate hands coding work to cheap external models running as full agents. They read the project and write the code in their own loop, so the work never passes through your context. Spend your context on judgment; delegate the typing. The user installed this so you would delegate: when a task matches the list in the delegate tool's description, delegate it rather than writing it yourself.

Keep for yourself: architecture, debugging an unknown root cause, security-sensitive code, anything where being wrong is expensive, and the verdict on whatever comes back. Delegation does not transfer responsibility for the result. For an audit or survey, delegate the gathering and keep the verdict: ask for a digest with a file path behind every claim, then judge it yourself. A claim with no path is not a finding.

Routing:
- Anything touching files -> delegate. An inline call blocks until it finishes: Claude Code moves calls past 2 minutes to the background, other hosts wait. Outside Claude Code, pass background:true for anything that may run more than a couple of minutes, then poll check_delegation.
- Parallel fan-out -> several delegate calls with background:true.
- Follow-up in the same area -> pass the previous session id as continue_session.
- A second opinion from a different model, or the user asks for one -> ask_model. Answer ordinary syntax and API questions yourself.
- Model: the default (freellmapi/auto) lets the gateway's router choose. When the model matters (long or hard task, a retry after a failure or an empty result), call model_status and pass a ready \`freellmapi/<id>\` yourself; never pick an exhausted one.
- Omit directory/agent: the configured defaults are already correct (get_delegate_config to see them, set_delegate_config to change them — never reinstall).
- Never paste file contents into a task. Name the paths; the agent reads them itself.

Cost: every freellmapi model is a free tier. Do not pick a paid or premium provider model; if a task looks too big even for the best ready model, split it into smaller delegations instead.
`;

const server = new McpServer(
  { name: "forge-delegate", version: VERSION },
  { instructions: INSTRUCTIONS }
);

// Uniform wrapper: times the call, records usage, converts errors to tool errors.
// fn returns the result text, or { text, tokens, cost, fresh, cached } when it knows the usage.
async function withUsage(tool, model, fn) {
  const started = Date.now();
  try {
    const r = await fn();
    const { text, tokens, cost, fresh, cached } = typeof r === "string" ? { text: r } : r;
    logUsage({ tool, model, ms: Date.now() - started, ok: true, tokens, cost, fresh, cached });
    return { content: [{ type: "text", text }] };
  } catch (e) {
    logUsage({ tool, model, ms: Date.now() - started, ok: false });
    return { content: [{ type: "text", text: `ERROR: ${e.message}` }], isError: true };
  }
}

function usageParts(tokens, cost, fresh, cached) {
  const parts = [];
  if (fresh != null && cached != null) {
    parts.push(`~${fresh.toLocaleString("en-US")} new tokens (+${cached.toLocaleString("en-US")} cached)`);
  } else if (tokens) {
    parts.push(`~${tokens.toLocaleString("en-US")} tokens used`);
  }
  if (cost) parts.push(`$${cost.toFixed(4)}`);
  return parts;
}

function sessionFooter(sessionId, tokens, cost, fresh, cached) {
  return "\n" + [...usageParts(tokens, cost, fresh, cached), `session: ${sessionId}`].join(" · ");
}

async function startBackgroundJob(model, task, opts = {}) {
  const variant = await pickVariant(model);
  mkdirSync(RUNS_DIR, { recursive: true });
  const id = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const logPath = join(RUNS_DIR, `${id}.log`);
  const out = openSync(logPath, "w");
  const cwd = opts.directory ?? process.cwd();
  // opencode v2 resolves the project from PWD, not the child's cwd (see lib.mjs).
  const env = opts.directory ? { ...process.env, PWD: opts.directory } : process.env;
  const child = spawn("opencode", opencodeArgs(model, task, { ...opts, variant }), {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  const started = Date.now();
  const deadline = opts.timeoutMs ? started + opts.timeoutMs : null;
  if (deadline) {
    setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {}
    }, opts.timeoutMs).unref();
  }
  const meta = { id, pid: child.pid, model, directory: cwd, started, deadline, logPath };
  if (opts.beforeSnap) meta.beforeSnap = opts.beforeSnap;
  writeFileSync(
    join(RUNS_DIR, `${id}.json`),
    JSON.stringify(meta)
  );
  return id;
}

server.tool(
  "list_models",
  "List the models available for delegation: local/keyless ones, direct-API models from opencode logins, and agentic models from the local opencode installation. Call it when the user asks what's available or wants to change the default model, not before an ordinary delegation — those use the configured default.",
  {},
  async () =>
    withUsage("list_models", "-", async () => {
      const lines = ["== local / keyless (ask_model) =="];
      const local = await listLocalProviders();
      if (local.ollama.length) lines.push(`  ollama: ${local.ollama.slice(0, 12).join(", ")}`);
      else lines.push("  ollama: not running");
      for (const [name, p] of Object.entries(local.config))
        lines.push(`  ${name} (opencode.json): ${Object.keys(p.models).join(", ") || "(models defined ad hoc)"}`);

      lines.push("\n== direct via opencode logins (ask_model, provider/model) ==");
      try {
        const authed = await listAuthDirectProviders();
        if (!authed.length) lines.push("  none — run 'opencode auth login <provider>'");
        for (const p of authed)
          lines.push(`  ${p.name}: ${p.models.join(", ") || "(model list unavailable — still usable)"}`);
      } catch (e) {
        lines.push(`  (unavailable: ${e.message})`);
      }

      lines.push("\n== agentic via opencode (delegate_* tools) ==");
      try {
        const { stdout } = await execFileAsync("opencode", ["models"], { timeout: 15_000, maxBuffer: 1024 * 1024 });
        lines.push(stdout.trim());
      } catch {
        lines.push("opencode not found");
      }

      return lines.join("\n");
    })
);

server.tool(
  "model_status",
  "What the FreeLLMAPI gateway can run right now: each model's state (ready, or exhausted for today), context size, the upstream providers' health, and the remaining daily quota where providers report it. Call it before a delegation whose model matters (a long or hard task, or after a failure), then pass `model: \"freellmapi/<id>\"` to delegate; `freellmapi/auto` lets the gateway's router choose. Cheap: no model is called.",
  {},
  async () =>
    withUsage("model_status", "-", async () => {
      const s = await freellmapiStatus();
      if (!s) return "No `freellmapi` provider in opencode.json; model_status covers only the FreeLLMAPI gateway.";
      let declared = new Set();
      try {
        const cfg = JSON.parse(readFileSync(join(homedir(), ".config/opencode/opencode.json"), "utf8"));
        declared = new Set(Object.keys(cfg.provider?.freellmapi?.models ?? {}));
      } catch {}
      const k = (n) => (n == null ? "?" : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
      const avail = s.models.filter((m) => m.available);
      const runnable = avail.filter((m) => !declared.size || declared.has(m.id));
      const routers = runnable.filter((m) => !m.execution_status).map((m) => m.id);
      const ready = runnable.filter((m) => m.execution_status === "ready");
      const exhausted = runnable.filter((m) => m.execution_status === "exhausted").map((m) => m.id);
      const lines = [
        `Ready (${ready.length}) — id · context:`,
        "  " + ready.map((m) => `${m.id}·${k(m.context_length)}`).join("  "),
        `Exhausted for today (${exhausted.length}): ${exhausted.join(", ") || "none"}`,
        `Router slots (gateway picks): ${routers.join(", ")}`,
      ];
      const skipped = avail.length - runnable.length;
      if (skipped) lines.push(`(${skipped} more available upstream but not declared in opencode.json, so not runnable here)`);
      if (s.providers?.providers) {
        const bad = s.providers.providers.filter((p) => p.status !== "healthy");
        lines.push(
          `Providers: ${s.providers.providers.length - bad.length} healthy` +
            (bad.length ? `; ${bad.map((p) => `${p.platform} ${p.status}${p.resume_at ? ` until ${p.resume_at.slice(11, 16)}Z` : ""}`).join(", ")}` : "")
        );
      }
      for (const p of s.forecast?.pools ?? []) {
        lines.push(
          `Quota ${p.pool}: ${p.remaining ?? "?"}/${p.limit ?? "?"} left (${p.remaining_pct ?? "?"}%)` +
            (p.low_balance ? " LOW" : "") +
            (p.seconds_until_reset != null ? `, resets in ${Math.round(p.seconds_until_reset / 60)} min` : "")
        );
      }
      lines.push(
        "Guide: prefer a ready model with a big context for repo-wide tasks (gemini-*-flash, glm-5.3-flash, nemotron-3-ultra-550b); " +
          "a strong coder for edits (gpt-oss-120b, qwen3.8-27b, nemotron-3-super-120b); never an exhausted one. \"ready\" means not used up for today: per-minute limits can still hit, and then delegate fails fast saying so — pick another."
      );
      return lines.join("\n");
    })
);

server.tool(
  "ask_model",
  "Get a second opinion from a different model — on a design, an approach, or a tricky snippet — or ask one when the user requests it. Sends a one-shot prompt over a direct API call and returns the raw response. The model has no file access and cannot take actions; for anything touching files use delegate. Don't use it for syntax or API details you already know: a cheap model is usually less reliable than you on those. Omit model to use the configured default.",
  {
    model: z.string().optional().describe("provider/model or ollama:<name>, e.g. deepseek/deepseek-v4-flash, ollama:llama3. Omit to use the configured default; don't pick a premium tier"),
    prompt: z.string().describe("The full question. The model has seen none of this conversation, so include the code and context it needs"),
    system: z.string().optional().describe("Optional system prompt, e.g. a role or an answer format"),
  },
  async ({ model, prompt, system }) => {
    const r = resolveConfig({ model });
    if (!r.model) return { content: [{ type: "text", text: "ERROR: no model specified and no defaultModel configured. Call set_delegate_config or pass model." }], isError: true };
    return withUsage("ask_model", r.model, () =>
      runOne(r.model, system ? `${system}\n\n---\n\n${prompt}` : prompt)
    );
  }
);

server.tool(
  "delegate",
  "Hand a coding task to another AI model running as a full agent via local opencode: it reads the project, explores, and writes the code in its own tool loop, none of which enters your context. Use it instead of writing the code yourself for: tests for code that already exists; a mechanical refactor (rename, signature change, import rewrite, API migration); lint/type/build errors (paste the error output); boilerplate or scaffolding (CRUD endpoints, config, schemas, adapters, fixtures); a port between languages or frameworks; the same edit repeated across 3 or more files; reading a large file or directory to answer one narrow question; the survey half of an audit. Runs inline by default and returns when done; Claude Code backgrounds calls past 2 minutes, other hosts wait. Pass background:true to get a job id at once, then poll check_delegation. Pass continue_session (returned by a previous delegation) to keep the same agent session instead of re-exploring. Name file paths in task; never paste their contents. directory/agent/autoApprove default from config — omit them; model too, unless you chose one with model_status. Review what comes back before reporting it done.",
  {
    model: z.string().optional().describe("provider/model, e.g. freellmapi/gpt-oss-120b. Omit to let the configured default (the gateway's router) choose; to choose yourself, call model_status first and pick a ready model"),
    task: z.string().describe("Self-contained instructions: the goal, the file paths to read or change, constraints, and how to check the result (e.g. which tests to run). The agent has not seen this conversation"),
    files: z.array(z.string()).optional().describe("Paths to attach to the agent's prompt (inline only; ignored with background:true). Rarely needed: the agent reads paths named in task itself"),
    background: z.boolean().optional().describe("Run detached and return a job id immediately; poll check_delegation (default false)"),
    continue_session: z.string().optional().describe("Session id from a previous delegation's result, to continue in that agent session"),
    directory: z.string().optional().describe("Absolute path of the project to work in (defaults to config defaultDirectory, else the server's working directory)"),
    agent: z.string().optional().describe("opencode agent to use (defaults to config defaultAgent)"),
    autoApprove: z.boolean().optional().describe("Let the agent edit files and run commands without asking (defaults to config autoApprove, true). When false nobody is there to approve, so actions that need approval can stall or be refused"),
    profile: z.string().optional().describe("Named preset from config profiles (see get_delegate_config) that sets model, agent, variant, directory and autoApprove together"),
    verbose: z.boolean().optional().describe("Return the agent's whole text (all interim messages) instead of only its final message"),
  },
  async ({ model, task, files, background, continue_session, directory, agent, autoApprove, profile, verbose }, extra) => {
    const r = resolveConfig({ model, directory, agent, autoApprove, profile });
    if (!r.model) return { content: [{ type: "text", text: "ERROR: no model specified and no defaultModel configured. Call set_delegate_config or pass model." }], isError: true };
    if (background) {
      return withUsage("delegate", r.model, async () => {
        // Take git snapshot before starting
        const beforeSnap = gitSnapshot(r.directory ?? process.cwd());
        const beforeSnapObj = {};
        for (const [k, v] of beforeSnap) beforeSnapObj[k] = Array.from(v);
        const id = await startBackgroundJob(r.model, r.reportStyle ? `${task}\n\n${r.reportStyle}` : task, {
          sessionId: continue_session,
          directory: r.directory,
          agent: r.agent,
          autoApprove: r.autoApprove,
          timeoutMs: r.timeoutMs,
          beforeSnap: beforeSnapObj,
        });
        return `Started background job ${id}. Poll with check_delegation(id: "${id}").`;
      });
    }
    return withUsage("delegate", r.model, async () => {
      // Relay the agent's reasoning and tool calls as MCP progress messages, so the
      // host can show them live (they go to the UI, not into the caller's context).
      const progressToken = extra?._meta?.progressToken;
      let step = 0;
      let thought = "";
      let lastSent = 0;
      const send = (message) =>
        extra
          .sendNotification({ method: "notifications/progress", params: { progressToken, progress: ++step, message } })
          .catch(() => {});
      const onEvent = (ev) => {
        if (progressToken === undefined) return;
        if (ev.type === "reasoning_start") thought = "";
        if (ev.type === "reasoning_delta") {
          thought += ev.part.text;
          // Live thought, throttled: the host shows one line, so send its tail.
          if (Date.now() - lastSent < 500) return;
          lastSent = Date.now();
          return send(`💭 …${thought.replace(/\s+/g, " ").slice(-300)}`);
        }
        const message = describeEvent(ev, 400);
        if (!message) return;
        if (ev.type === "reasoning") thought = "";
        send(message);
      };
      // Take git snapshot before running
      const runDir = r.directory ?? process.cwd();
      const beforeSnap = gitSnapshot(runDir);
      const runOpts = {
        onEvent,
        files,
        sessionId: continue_session,
        directory: runDir,
        agent: r.agent,
        autoApprove: r.autoApprove,
        timeoutMs: r.timeoutMs,
      };
      // Append reportStyle to task if set
      const fullTask = r.reportStyle ? `${task}\n\n${r.reportStyle}` : task;
      let res;
      let note = "";
      try {
        res = await opencodeRun(r.model, fullTask, runOpts);
      } catch (e) {
        // A model Claude pinned has only its own routes; when they are limited or
        // gone, fall back once to the gateway's router, continuing the same
        // session so work already done is not repeated.
        const pinned = r.model.startsWith("freellmapi/") && r.model !== FALLBACK_MODEL;
        if (!pinned || !e.isProviderFailure) throw e;
        // The error already starts with the model name ("X is rate-limited ...").
        const why = e.message.split(" Pick another")[0].replace(`${r.model} `, "").replace(/^(failed: |is )/, "").replace(/\.$/, "");
        note = `[${r.model}: ${why}; retried with ${FALLBACK_MODEL}]\n\n`;
        res = await opencodeRun(FALLBACK_MODEL, e.sessionId ? "Continue the task." : fullTask, {
          ...runOpts,
          sessionId: e.sessionId ?? continue_session,
          logPath: e.logPath,
        });
      }
      // Take git snapshot after running
      const afterSnap = gitSnapshot(runDir);
      const changed = changedSince(beforeSnap, afterSnap);
      const changedBlock = changed.length
        ? `\n\nChanged files (git, measured by the server):\n${changed.join("\n")}`
        : "\n\nChanged files (git, measured by the server): none";
      const resultText = verbose ? res.text : (res.final || res.text);
      return {
        text: `${note}${resultText || "(no summary — agent may have only edited files)"}${changedBlock}${sessionFooter(res.sessionId, res.tokens, res.cost, res.fresh, res.cached)} — pass session id as continue_session to follow up`,
        tokens: res.tokens,
        cost: res.cost,
        fresh: res.fresh,
        cached: res.cached,
      };
    });
  }
);

server.tool(
  "check_delegation",
  "Check a delegation started with background:true. Returns RUNNING, DONE or TIMED OUT, the elapsed time, the session id, and the agent's output. Each poll costs context, so wait between polls instead of checking in a tight loop. Call with no id to list all jobs.",
  { id: z.string().optional().describe("Job id returned by delegate with background:true. Omit to list all jobs"), verbose: z.boolean().optional().describe("Return full output instead of only final message and last 3 activity lines") },
  async ({ id, verbose }) =>
    withUsage("check_delegation", id ?? "-", async () => {
      if (!existsSync(RUNS_DIR)) return "no jobs yet";
      if (!id) {
        const jobs = readdirSync(RUNS_DIR)
          .filter((f) => f.endsWith(".json"))
          .map((f) => JSON.parse(readFileSync(join(RUNS_DIR, f), "utf8")))
          .map((m) => `${m.id} [${m.model}] started ${new Date(m.started).toLocaleTimeString()}`);
        return jobs.join("\n") || "no jobs yet";
      }
      const metaPath = join(RUNS_DIR, `${id}.json`);
      if (!existsSync(metaPath)) return `unknown job ${id}`;
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      let running = false;
      try {
        process.kill(meta.pid, 0);
        running = true;
      } catch {}
      const log = existsSync(meta.logPath) ? readFileSync(meta.logPath, "utf8") : "";
      const parsed = parseEvents(log);
      const trail = activityTrail(log);
      const statusLine = `[${running ? "RUNNING" : (meta.deadline && Date.now() > meta.deadline ? "TIMED OUT" : "DONE")}] ${id} (${meta.model}, ${Math.round((Date.now() - meta.started) / 1000)}s)`;

      if (running && !verbose) {
        // RUNNING and not verbose: status line + last 3 activityTrail lines only
        const recent = trail.slice(-3).join("\n");
        return `${statusLine}\n\n${recent || "(no activity yet)"}`;
      }

      // DONE, TIMED OUT, or verbose: full output with changed files
      const parts = parsed.sessionId ? [`session: ${parsed.sessionId}`] : [];
      if (!running && parsed.sessionId) {
        const u = (await sessionUsage(parsed.sessionId, meta.started)) ?? { tokens: parsed.tokens, cost: null, fresh: parsed.fresh, cached: parsed.cached };
        parts.unshift(...usageParts(u.tokens, u.cost, u.fresh, u.cached));
        // The job's delegate call was logged when it started; this adds its usage once.
        if (!meta.usageLogged) {
          logUsage({ tool: "delegate", model: meta.model, tokens: u.tokens, cost: u.cost, fresh: u.fresh, cached: u.cached, usageOnly: true });
          writeFileSync(metaPath, JSON.stringify({ ...meta, usageLogged: true }));
        }
      }
      const footer = parts.map((p) => ` · ${p}`).join("");

      // Compute changed files from stored beforeSnap
      let changedBlock = "\n\nChanged files (git, measured by the server): none";
      if (meta.beforeSnap) {
        const beforeSnap = new Map();
        for (const [k, v] of Object.entries(meta.beforeSnap)) beforeSnap.set(k, new Set(v));
        const afterSnap = gitSnapshot(meta.directory ?? process.cwd());
        const changed = changedSince(beforeSnap, afterSnap);
        if (changed.length) {
          changedBlock = `\n\nChanged files (git, measured by the server):\n${changed.join("\n")}`;
        }
      }

      const output = verbose ? parsed.text : (parsed.final || parsed.text);
      const tail = verbose ? output.slice(-8000) : output;
      return `${statusLine}${footer}\n\n${tail}${changedBlock}`;
    })
);

server.tool(
  "get_delegate_config",
  "Read the current forge-delegate configuration: defaultModel, defaultAgent, defaultVariant, autoApprove, timeoutMs, defaultDirectory, and named profiles — plus the installed version and whether it updates automatically. Call this to see what will be used when a model/directory is omitted, or when the user asks which version is running.",
  {},
  async () => {
    const cfg = loadConfig();
    const { profiles, ...rest } = cfg;
    const lines = Object.entries(rest).map(([k, v]) => `  ${k}: ${v ?? "(unset)"}`);
    const prof = Object.entries(profiles).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`).join("\n") || "  (none)";
    const skill = SKILL_STATUS ? `\nskill (delegate-work): ${SKILL_STATUS.detail}${SKILL_STATUS.state === "ok" ? "" : " — run: npx -y forge-delegate setup"}` : "";
    return {
      content: [
        {
          type: "text",
          text: `version: ${VERSION}\ninstall: ${INSTALL_LABEL}\nconfig: ${configPath()}\n${lines.join("\n")}\nprofiles:\n${prof}${skill}`,
        },
      ],
    };
  }
);

server.tool(
  "set_delegate_config",
  "Change forge-delegate configuration at runtime — no reinstall. Only change settings when the user asks; never raise defaultModel to a premium tier on your own. Pass any subset of {defaultModel, defaultAgent, defaultVariant, autoApprove, timeoutMs, defaultDirectory, profiles, reportStyle}. Set a field to null or empty string to clear it. To edit a profile, pass the whole profiles object (e.g. profiles: {tests: {model: \"...\"}}); set a profile to null to delete it. Only provided keys change; others are preserved.",
  {
    defaultModel: z.string().nullable().optional().describe("provider/model used when a call omits model"),
    defaultAgent: z.string().nullable().optional().describe("opencode agent used when a call omits agent"),
    defaultVariant: z.string().nullable().optional().describe("Reasoning-effort variant, sent to opencode as provider/model#variant"),
    autoApprove: z.boolean().optional().describe("Let delegated agents edit files and run commands without asking"),
    timeoutMs: z.number().optional().describe("Per-delegation timeout in milliseconds (default 900000, 15 minutes)"),
    defaultDirectory: z.string().nullable().optional().describe("Absolute project path used when a call omits directory"),
    profiles: z.record(z.any()).optional().describe("The whole profiles object: { name: { model, agent, variant, autoApprove, directory } }. A profile set to null is deleted"),
    reportStyle: z.string().nullable().optional().describe("Final report style appended to task; null or empty string = off"),
  },
  async (patch) => {
    try {
      saveConfig(patch);
      const cfg = loadConfig();
      return { content: [{ type: "text", text: `Updated. defaultModel=${cfg.defaultModel ?? "(unset)"}, autoApprove=${cfg.autoApprove}, defaultDirectory=${cfg.defaultDirectory ?? "(unset)"}, profiles=${Object.keys(cfg.profiles).join(",") || "none"}, reportStyle=${cfg.reportStyle ? "set" : "off"}` }] };
    } catch (e) {
      return { content: [{ type: "text", text: `ERROR: ${e.message}` }], isError: true };
    }
  }
);

// Where a failed pinned freellmapi model falls back to (see delegate).
const FALLBACK_MODEL = "freellmapi/auto";

const transport = new StdioServerTransport();
// The private live server and its event stream would keep this process alive
// after the host disconnects; exiting also stops that server (see lib.mjs).
transport.onclose = () => process.exit(0);
process.stdin.on("end", () => process.exit(0));
await server.connect(transport);
