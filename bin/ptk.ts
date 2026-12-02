#!/usr/bin/env node
// ptk: the same logic the extension uses, for humans and CI.
//   ptk doctor [--strict] [--fix]   check pi, pi-subagents, conflicts, rg/fd, browser, config (--fix: package paths)
//   ptk facts [share]           facts saved on this machine; share = copy them into .pi/ptk/facts.json to commit
//   ptk env                     print what the agent is told about this machine and repo
//   ptk tools | ptk run <name> [args...]
//   ptk caps [--apply]          per-role context windows through pi's model overrides
//   ptk demo [dir]              create a throwaway repo to try /team on
//   ptk plan <tasks.json> [--script]   show how tasks become lanes (and the workflow script)
//   ptk leads [n]               lead sessions running on this machine, their status, claimed files, tasks and the last n messages
//   ptk playbooks [check [dir]] list playbooks; check = enforce the length limits (for a team playbook repo's CI)
//   ptk feedback [days] [--repo name]  where the tooling cost time (from pi's session files), to hand to an agent
//   ptk job <start|ls|show|stop|say|wait>  run pi from the command line (Claude Code, a script, CI) and watch it
//   ptk web [-p port] [-H host] pi in the browser (pi-web): images, session list; the terminal keeps working

import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, cpSync, existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { formatBoard, formatLog, readCards, readLog } from "../lib/board.ts";
import { formatLease, leaseDir, readLeases } from "../lib/leases.ts";
import {
  archiveResult,
  checkBrief,
  currentResult,
  formatEventNotes,
  formatJobDetail,
  formatJobLine,
  jobDir,
  runningJobOwners,
  stopJob,
  listJobs,
  newJobId,
  readEvents,
  readJob,
  readPrompt,
  readResult,
  runRound,
  statusOf,
  stopJobsHolding,
  takeHolds,
  writeJob,
  writePrompt,
} from "../lib/jobs.ts";
import { formatTasks, readTasks } from "../lib/xtasks.ts";
import { checkPlaybook, listPlaybooks } from "../lib/playbook.ts";
import { formatFriction, frictionFromFiles, runLanes, runPhases, sessionFiles } from "../lib/feedback.ts";
import { readRunValue } from "../lib/harvest.ts";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentDir, backslashSources, findRepoRoot, globalDataDir, loadConfig, localProjectDataDir, playbookDirs, projectDataDir } from "../lib/config.ts";
import { factFilePath, mergeFactFiles, readFactFile, writeFactFile } from "../lib/facts.ts";
import { detectEnv, formatEnv, realProbe, which } from "../lib/env.ts";
import { buildTeamScript, planLanes, roleModels, validateTasks, type TeamTask } from "../lib/team.ts";
import { discoverTools, formatToolList, toolArgv } from "../lib/toolbox.ts";
import { modelCaps } from "../lib/session.ts";
import { webCommand } from "../lib/web.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = process.cwd();
const [cmd, ...rest] = process.argv.slice(2);

function tools() {
  const repo = findRepoRoot(cwd);
  return discoverTools([
    { dir: join(ROOT, "toolbox"), layer: "bundled" },
    { dir: join(globalDataDir(), "toolbox"), layer: "global" },
    ...(repo ? [{ dir: join(projectDataDir(cwd), "toolbox"), layer: "project" as const }] : []),
  ]);
}

function probe() {
  return realProbe(cwd, findRepoRoot(cwd), [join(agentDir(), "bin"), join(globalDataDir(), "bin")]);
}

const JOB_USAGE = [
  "usage: ptk job start --brief <file> [--name n] [--model m] [--thinking t] [--tools a,b] [--cwd dir] [--hold <resource>]... [--accept \"<command>\"]... [--force-brief]",
  "       ptk job ls [--all]                running jobs (with --all: every job), what they did last, what they hold",
  "       ptk job show <id> [--events N]    details, the last N events, and the verdict",
  "       ptk job stop <id>... | ptk job stop --hold <pattern>   stop the whole process tree; bench:* stops every bench holder",
  "       ptk job say <id> \"<follow-up>\"    ask the same session again (a new round; refused while it runs)",
  "       ptk job wait <id>... [--timeout sec]   block until they end: 0 all passed, 1 otherwise, 124 timeout",
  "",
  "A job is pi in the background with a task sheet: its events are written to disk while it runs, its acceptance",
  "commands run in its folder when it stops, and what it holds (a bench, a port, a database) is a resource lease.",
].join("\n");

/** `--flag value`, `--flag=value`, repeated flags; everything else is positional. */
function parseFlags(args: string[], booleans: string[] = []): { flags: Map<string, string[]>; positional: string[] } {
  const flags = new Map<string, string[]>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    let value = eq >= 0 ? a.slice(eq + 1) : "";
    if (eq < 0 && !booleans.includes(name) && i + 1 < args.length && !args[i + 1].startsWith("--")) value = args[++i];
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { flags, positional };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function jobCli(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const dataDir = globalDataDir();
  const { flags, positional } = parseFlags(rest, ["all", "force-brief"]);
  const now = Date.now();
  const statusOfJob = (id: string) => {
    const dir = jobDir(dataDir, id);
    const job = readJob(dir);
    return job ? { dir, job, result: readResult(dir), status: statusOf(job, readResult(dir)) } : undefined;
  };
  switch (sub) {
    case "start": {
      const briefPath = flags.get("brief")?.[0]?.trim();
      if (!briefPath) {
        console.error("ptk job start: --brief <file> is required\n" + JOB_USAGE);
        return 2;
      }
      const brief = resolve(process.cwd(), briefPath);
      if (!existsSync(brief)) {
        console.error(`ptk job start: no task sheet at ${brief}`);
        return 2;
      }
      const text = readFileSync(brief, "utf8");
      const accept = (flags.get("accept") ?? []).map((a) => a.trim()).filter(Boolean);
      const holds = (flags.get("hold") ?? []).map((h) => h.trim()).filter(Boolean);
      const cwd = resolve(process.cwd(), flags.get("cwd")?.[0]?.trim() || ".");
      const force = flags.has("force-brief");
      const check = checkBrief(text, accept);
      if (check.problems.length && !force) {
        console.error(`The task sheet is not good enough (fix it, or pass --force-brief to start anyway):\n${check.problems.map((p) => `- ${p}`).join("\n")}`);
        return 2;
      }
      const id = newJobId();
      const name = flags.get("name")?.[0]?.trim() || id;
      const job = {
        id,
        name,
        brief,
        cwd,
        model: flags.get("model")?.[0]?.trim() || undefined,
        thinking: flags.get("thinking")?.[0]?.trim() || undefined,
        tools: flags.get("tools")?.[0]?.trim() || undefined,
        sessionId: id,
        holds,
        accept,
        status: "running" as const,
        startedAt: new Date(now).toISOString(),
        round: 1,
        ...(force && check.problems.length ? { forced: true } : {}),
        ...(check.warnings.length || (force && check.problems.length) ? { warnings: [...check.problems, ...check.warnings] } : {}),
      };
      const dir = jobDir(dataDir, id);
      writeJob(dir, job);
      // This process stands in as the job's watcher until the real one is spawned: a record with no pid and no
      // watcherPid reads as died, and a died job holds nothing, so the lease written below would not count and two
      // starts at the same moment would both get the same bench.
      writeJob(dir, { ...job, watcherPid: process.pid });
      try {
        takeHolds(dataDir, job);
      } catch (error) {
        console.error((error as Error).message);
        rmSync(dir, { recursive: true, force: true });
        return 2;
      }
      writePrompt(dir, 1, text);
      // The watcher runs on its own: its errors go to a file in the job folder, so a job that dies says why.
      const watchLog = openSync(join(dir, "watch.err.log"), "a");
      const watcher = spawn(process.execPath, [join(ROOT, "bin", "ptk.ts"), "job", "_watch", id, "1"], { detached: true, stdio: ["ignore", "ignore", watchLog], windowsHide: true, env: process.env });
      watcher.unref();
      closeSync(watchLog);
      writeJob(dir, { ...readJob(dir)!, watcherPid: watcher.pid });
      console.log(
        [
          `job ${id} started${job.name !== id ? ` (${job.name})` : ""}`,
          `  folder: ${cwd}`,
          `  holds: ${holds.length ? holds.join(", ") : "(none)"}`,
          `  accept: ${accept.length ? accept.join(" | ") : "(none from --accept: the sheet's own section is passed to pi)"}`,
          ...(job.forced ? ["  forced: the task sheet did not pass the checks"] : []),
          ...(job.warnings?.length && !job.forced ? job.warnings.map((w) => `  warning: ${w}`) : []),
          `  watch: ptk job ls | ptk job show ${id} | ptk job wait ${id}`,
        ].join("\n"),
      );
      return 0;
    }
    case "ls": {
      const all = flags.has("all");
      const rows = listJobs(dataDir).filter((job) => {
        if (all) return true;
        const dir = jobDir(dataDir, job.id);
        if (statusOf(job, readResult(dir)) === "running") return true;
        const ended = job.endedAt ? Date.parse(job.endedAt) : NaN;
        return Number.isFinite(ended) && now - ended < 3_600_000;
      });
      if (!rows.length) {
        console.log("no jobs (ptk job start --brief <file>)");
        return 0;
      }
      for (const job of rows) {
        const dir = jobDir(dataDir, job.id);
        console.log(formatJobLine(job, readResult(dir), readEvents(dir), now));
      }
      return 0;
    }
    case "show": {
      const id = positional[0];
      const s = id ? statusOfJob(id) : undefined;
      if (!id || !s) {
        console.error(`no job ${id ?? "<id>"}\n${JOB_USAGE}`);
        return 2;
      }
      console.log(formatJobDetail(s.job, s.result, readEvents(s.dir), now));
      const n = Number(flags.get("events")?.[0] ?? 0);
      if (flags.has("events") && (!Number.isInteger(n) || n < 0)) {
        console.error(`ptk job show: --events takes the number of events to list, got "${flags.get("events")?.[0] ?? ""}"`);
        return 2;
      }
      if (n > 0) {
        const notes = formatEventNotes(readEvents(s.dir), n);
        console.log(`\nlast ${notes.length} event(s):`);
        for (const line of notes) console.log(`  ${line}`);
      }
      return 0;
    }
    case "stop": {
      const pattern = flags.get("hold")?.[0]?.trim();
      if (pattern) {
        const stopped = stopJobsHolding(dataDir, pattern);
        console.log(stopped.length ? `stopped ${stopped.length} job(s) holding ${pattern}: ${stopped.join(", ")}` : `no running job holds ${pattern}`);
        return stopped.length ? 0 : 1;
      }
      if (!positional.length) {
        console.error(`ptk job stop <id> | ptk job stop --hold <pattern>\n${JOB_USAGE}`);
        return 2;
      }
      let code = 0;
      for (const id of positional) {
        const s = statusOfJob(id);
        if (!s) {
          console.error(`no job ${id}`);
          code = 2;
          continue;
        }
        if (s.status !== "running") {
          console.log(`job ${id} is not running (${s.status})`);
          continue;
        }
        const r = stopJob(dataDir, s.job);
        if (!r.stopped) {
          console.log(`job ${id} finished on its own before it was stopped (${statusOfJob(id)?.status}); nothing to kill`);
          continue;
        }
        const released = (s.job.holds ?? []).join(", ");
        console.log(`job ${id} stopped${r.killed ? "" : " (its process was already gone)"}${released ? `; released ${released}` : ""}`);
      }
      return code;
    }
    case "say": {
      const id = positional[0];
      const question = positional.slice(1).join(" ").trim();
      const s = id ? statusOfJob(id) : undefined;
      if (!id || !s || !question) {
        console.error(`ptk job say <id> "<follow-up>"\n${JOB_USAGE}`);
        return 2;
      }
      if (s.status === "running") {
        console.error(`job ${id} is still running; wait for it (ptk job wait ${id}) or stop it first`);
        return 2;
      }
      const round = (s.job.round || 1) + 1;
      // Marked running with this process as the watcher before the lease is taken: otherwise the job reads as died
      // for a moment and the lease it just took would be ignored by everyone (including another start).
      writeJob(s.dir, { ...s.job, status: "running", round, watcherPid: process.pid, endedAt: undefined });
      // The round that ended gave the holds back: take them again before the follow-up uses them, or refuse.
      try {
        takeHolds(dataDir, s.job);
      } catch (error) {
        writeJob(s.dir, s.job);
        console.error((error as Error).message);
        return 2;
      }
      writePrompt(s.dir, round, question);
      // The old verdict belongs to the round that is over: keep it as result.<round-1>.json, so a wait waits for the new one.
      archiveResult(s.dir, round);
      const watchLog = openSync(join(s.dir, "watch.err.log"), "a");
      const watcher = spawn(process.execPath, [join(ROOT, "bin", "ptk.ts"), "job", "_watch", id, String(round)], { detached: true, stdio: ["ignore", "ignore", watchLog], windowsHide: true, env: process.env });
      watcher.unref();
      closeSync(watchLog);
      writeJob(s.dir, { ...s.job, status: "running", round, watcherPid: watcher.pid, endedAt: undefined });
      console.log(`job ${id}: round ${round} started with the same session (${s.job.sessionId}); watch it with ptk job show ${id}`);
      return 0;
    }
    case "wait": {
      const ids = positional;
      if (!ids.length) {
        console.error(`ptk job wait <id>... [--timeout sec]\n${JOB_USAGE}`);
        return 2;
      }
      for (const id of ids)
        if (!statusOfJob(id)) {
          console.error(`no job ${id}`);
          return 2;
        }
      const requested = Number(flags.get("timeout")?.[0] ?? 14_400);
      if (!Number.isFinite(requested) || requested <= 0) {
        console.error(`ptk job wait: --timeout takes a number of seconds, got "${flags.get("timeout")?.[0] ?? ""}"`);
        return 2;
      }
      const timeoutSec = Math.max(1, Math.round(requested));
      const deadline = Date.now() + timeoutSec * 1000;
      for (;;) {
        const running = ids.filter((id) => statusOfJob(id)?.status === "running");
        if (!running.length) break;
        if (Date.now() > deadline) {
          console.log(`timeout after ${timeoutSec}s: still running: ${running.join(", ")}`);
          return 124;
        }
        await sleep(1000);
      }
      let all = true;
      for (const id of ids) {
        const s = statusOfJob(id)!;
        const verdict = currentResult(s.job, s.result)?.verdict ?? "-";
        if (verdict !== "pass") all = false;
        console.log(`${id}  ${s.status}  verdict:${verdict}${s.result?.mismatch ? "  (pi said it was done)" : ""}`);
      }
      return all ? 0 : 1;
    }
    case "_watch": {
      // The detached watcher: one round of pi, then the acceptance commands. Not for humans.
      const id = positional[0];
      const round = Math.max(1, Math.round(Number(positional[1] ?? 1)));
      const dir = id ? jobDir(dataDir, id) : "";
      const job = dir ? readJob(dir) : undefined;
      if (!job || !dir) return 2;
      if (job.status === "stopped") return 0;
      try {
        await runRound({ dataDir, job, prompt: readPrompt(dir, round), round });
      } catch (error) {
        // Never leave a job looking alive: the reason goes into its verdict.
        const message = `the watcher failed: ${(error as Error).message}`;
        writeFileSync(join(dir, "result.json"), JSON.stringify({ claimed: message, accept: [], verdict: "fail", mismatch: false, at: new Date().toISOString(), round }, null, 2) + "\n");
        writeJob(dir, { ...job, status: "failed", endedAt: new Date().toISOString() });
      }
      return 0;
    }
    default:
      console.log(JOB_USAGE);
      return sub && sub !== "--help" && sub !== "-h" && sub !== "help" ? 2 : 0;
  }
}

function doctor(strict: boolean, fix: boolean): number {
  let bad = 0;
  const line = (ok: boolean | "warn", label: string, detail = "") => {
    if (ok === false) bad++;
    console.log(`${ok === true ? "✓" : ok === "warn" ? "!" : "✗"} ${label}${detail ? `  ${detail}` : ""}`);
  };
  const major = Number(process.versions.node.split(".")[0]);
  const minor = Number(process.versions.node.split(".")[1]);
  line(major > 22 || (major === 22 && minor >= 19), "Node.js >= 22.19", process.version);
  // On Windows `pi` is pi.cmd, which only runs through a shell.
  const pi = spawnSync("pi", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
  line(pi.status === 0, "pi installed", pi.status === 0 ? pi.stdout.trim() : "npm i -g @earendil-works/pi-coding-agent");
  const settingsFile = join(agentDir(), "settings.json");
  let settings = existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : "";
  const slashed = backslashSources(settings);
  if (slashed.length && fix) {
    copyFileSync(settingsFile, `${settingsFile}.bak-${Date.now()}`);
    const s = JSON.parse(settings) as { packages: (string | { source?: string })[] };
    s.packages = s.packages.map((p) => (typeof p === "string" ? p.replace(/\\/g, "/") : { ...p, source: p.source?.replace(/\\/g, "/") }));
    settings = JSON.stringify(s, null, 2) + "\n";
    writeFileSync(settingsFile, settings);
    line(true, "package paths use forward slashes", `fixed ${slashed.length} path(s) in ${settingsFile}; restart pi`);
  } else
    line(!slashed.length, "package paths use forward slashes", slashed.length ? `${slashed.join(", ")}: pi-subagents cannot load this package's agents. Run: ptk doctor --fix` : "");
  const subagentsDir = join(agentDir(), "npm", "node_modules", "pi-subagents");
  line(/pi-subagents/.test(settings) || existsSync(subagentsDir), "pi-subagents installed", "pi install npm:pi-subagents");
  line(/pi-team-kit/.test(settings), "pi-team-kit registered in pi", "pi install git:github.com/stywzn/pi-team-kit");
  const oldExample = join(agentDir(), "extensions", "subagent");
  const conflict = existsSync(join(oldExample, "index.ts")) || existsSync(join(oldExample, "index.js"));
  line(!conflict, "no conflicting subagent extension", conflict ? `${oldExample} also registers "subagent"; move it away` : "");
  const userAgents = join(agentDir(), "agents");
  const shadow = existsSync(userAgents) ? readdirSync(userAgents).filter((f) => ["worker.md", "reviewer.md", "scout.md"].includes(f)) : [];
  line(shadow.length ? "warn" : true, "built-in subagents not shadowed", shadow.length ? `${userAgents}: ${shadow.join(", ")} override pi-subagents built-ins` : "");
  const p = probe();
  const ensure = `pi downloads it on first use; to install now: bash ${join(ROOT, "skills", "fast-search", "scripts", "ensure-rg-fd.sh")}`;
  line(which(p, "rg") ? true : "warn", "ripgrep (rg)", which(p, "rg") ?? ensure);
  line(which(p, "fd") || which(p, "fdfind") ? true : "warn", "fd", which(p, "fd") ?? which(p, "fdfind") ?? ensure);
  // ESM import() needs a file:// URL; a bare C:\ path fails on Windows.
  const browserUrl = pathToFileURL(join(ROOT, "toolbox", "_lib", "browser.mjs")).href;
  const browser = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(browserUrl)}).then(m=>{const b=m.findBrowser();console.log(b?b.path:"")})`], { encoding: "utf8" });
  const b = browser.stdout.trim();
  line(b ? true : "warn", "browser for md2pdf/shot", b || "none found (only needed for md2pdf/shot)");
  line(existsSync(join(ROOT, "node_modules", "marked")) ? true : "warn", "md2pdf dependency (marked)", "run npm install in the package directory");
  const { files, warnings } = loadConfig(cwd);
  line(warnings.length ? "warn" : true, "config", [...files, ...warnings].join("; ") || "defaults");
  console.log(bad ? `\n${bad} problem(s).` : "\nAll good.");
  return strict && bad ? 1 : 0;
}

switch (cmd) {
  case "doctor":
    process.exit(doctor(rest.includes("--strict"), rest.includes("--fix")));
  case "env": {
    console.log(formatEnv(detectEnv(probe())));
    break;
  }
  case "tools":
    console.log(formatToolList(tools(), 500) || "toolbox is empty");
    break;
  case "run": {
    const [name, ...args] = rest;
    const tool = tools().find((t) => t.name === name);
    if (!tool) {
      console.error(`no tool "${name ?? ""}". Try: ptk tools`);
      process.exit(2);
    }
    const argv = toolArgv(tool, args, detectEnv(probe()).python);
    const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
  case "facts": {
    // Facts the agent saved live in .git/ptk (never dirty the tree). `share` copies them into .pi/ptk/facts.json to commit.
    const local = localProjectDataDir(cwd);
    if (!local) {
      console.error("not inside a git repository");
      process.exit(2);
    }
    const localFile = factFilePath(local);
    const sharedFile = factFilePath(projectDataDir(cwd));
    const mine = readFactFile(localFile);
    if (rest[0] === "share") {
      const { file, added, updated } = mergeFactFiles(readFactFile(sharedFile), mine);
      writeFactFile(sharedFile, file);
      console.log(`${sharedFile}: ${added} added, ${updated} updated. Review and commit it to share with the team.`);
      break;
    }
    const shared = readFactFile(sharedFile);
    console.log(`This machine (${localFile}): ${mine.facts.length} facts, ${mine.pitfalls.length} pitfalls`);
    console.log(`Team (${sharedFile}): ${shared.facts.length} facts, ${shared.pitfalls.length} pitfalls`);
    for (const f of mine.facts) console.log(`  [project/${f.id}] ${f.text}`);
    for (const p of mine.pitfalls) console.log(`  [project/${p.id}] pitfall /${p.match}/: ${p.message}`);
    console.log("\n`ptk facts share` copies this machine's facts into the team file.");
    break;
  }
  case "caps": {
    // Per-role context caps through pi's own model overrides: pi then compacts subagents between turns at their budget.
    const { config } = loadConfig(cwd);
    const settingsPath = join(agentDir(), "settings.json");
    const settings = existsSync(settingsPath) ? (JSON.parse(readFileSync(settingsPath, "utf8")) as { defaultProvider?: string; defaultModel?: string }) : {};
    const lead = settings.defaultProvider && settings.defaultModel ? `${settings.defaultProvider}/${settings.defaultModel}` : "";
    const m = config.team.models;
    const roles = { lead, planner: m.planner || lead, worker: m.worker || lead, verifier: m.verifier || lead };
    const caps = modelCaps(roles, config.context);
    if (Object.keys(caps).length === 0) {
      console.error("No models known: set team.models in ptk.json or defaultProvider/defaultModel in pi settings.");
      process.exit(2);
    }
    console.log("Roles:", Object.entries(roles).map(([r, s]) => `${r}=${s || "?"}`).join(", "));
    console.log("Context window per model (role budget + 16k compaction reserve):");
    for (const [p, ids] of Object.entries(caps)) for (const [id, v] of Object.entries(ids)) console.log(`  ${p}/${id}: ${v.contextWindow}`);
    if (!rest.includes("--apply")) {
      console.log("\nNothing changed. Run `ptk caps --apply` to merge this into ~/.pi/agent/models.json (a backup is kept).");
      break;
    }
    const modelsPath = join(agentDir(), "models.json");
    const current = existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, "utf8")) : {};
    if (existsSync(modelsPath)) copyFileSync(modelsPath, `${modelsPath}.bak-${Date.now()}`);
    current.providers ??= {};
    for (const [p, ids] of Object.entries(caps)) {
      current.providers[p] ??= {};
      current.providers[p].modelOverrides ??= {};
      for (const [id, v] of Object.entries(ids)) current.providers[p].modelOverrides[id] = { ...current.providers[p].modelOverrides[id], ...v };
    }
    writeFileSync(modelsPath, JSON.stringify(current, null, 2) + "\n");
    console.log(`\nWrote ${modelsPath}. Restart pi (or /reload) to apply.`);
    break;
  }
  case "demo": {
    // A throwaway git repo to try /team on, without touching real work.
    const target = resolve(rest[0] ?? join(process.env.HOME ?? process.env.USERPROFILE ?? ".", "code", "ptk-demo"));
    if (existsSync(target)) {
      console.error(`${target} already exists; pass another directory: ptk demo <dir>`);
      process.exit(2);
    }
    cpSync(join(ROOT, "examples", "demo-repo"), target, { recursive: true });
    writeFileSync(join(target, ".gitignore"), "__pycache__/\n.pi/subagents/\n");
    const git = (...a: string[]) => spawnSync("git", ["-C", target, ...a], { stdio: "ignore" }).status;
    git("init", "-q", "-b", "main");
    git("add", "-A");
    if (git("commit", "-q", "-m", "ptk demo") !== 0) git("-c", "user.name=ptk-demo", "-c", "user.email=ptk-demo@localhost", "commit", "-q", "-m", "ptk demo");
    console.log(`Demo repo ready: ${target}\n\nNext:\n  cd ${target} && pi\n\nThen paste the /team line from README.md, or type your own goal after /team.`);
    break;
  }
  case "plan": {
    const file = rest.find((a) => !a.startsWith("--"));
    if (!file) {
      console.error("usage: ptk plan <tasks.json> [--script]");
      process.exit(2);
    }
    const input = JSON.parse(readFileSync(file, "utf8")) as { goal?: string; tasks: TeamTask[]; gate?: string; constraints?: string[] };
    const cfg = loadConfig(cwd).config.team;
    const lanes = planLanes(validateTasks(input.tasks, cfg.maxTasks), cfg.maxParallel);
    for (const l of lanes) console.log(`${l.key}: ${l.tasks.map((t) => t.key).join(" + ")}  [${l.files.join(", ")}]`);
    if (rest.includes("--script")) {
      // Same plan fields team_run builds, so the printed script matches what would really run.
      const t = loadConfig(cwd).config.team;
      const gate = (input.gate ?? t.gate).trim() || detectEnv(probe()).testCommand || "";
      console.log(
        buildTeamScript({
          goal: input.goal ?? "",
          lanes,
          gate,
          gateTimeoutSec: t.gateTimeoutSec,
          maxRounds: t.maxRounds,
          workerAgent: t.workerAgent,
          verifierAgent: t.verifierAgent,
          plannerAgent: t.plannerAgent,
          maxTasks: t.maxTasks,
          models: roleModels(t.models, t.thinking),
          childTimeoutMs: t.childTimeoutMin * 60_000,
          checkpointMs: t.checkpointMin * 60_000,
          laneTests: t.laneTests,
          maxLanes: t.maxParallel,
          constraints: (input.constraints ?? []).map(String).filter(Boolean).slice(0, 10),
        }),
      );
    }
    break;
  }
  case "leads": {
    const dir = join(globalDataDir(), "board");
    const cards = readCards(dir);
    const leases = readLeases(leaseDir(dir), new Set(cards.map((c) => c.owner)), Date.now(), runningJobOwners());
    const tasks = readTasks(dir);
    const fileLeases = leases.filter((l) => l.kind !== "resource");
    const resourceLeases = leases.filter((l) => l.kind === "resource");
    console.log(
      [
        formatBoard(cards, "", Date.now(), homedir()),
        ...(fileLeases.length ? ["", "Claimed files:", ...fileLeases.map((l) => `- ${formatLease(l)}`)] : []),
        ...(resourceLeases.length ? ["", "Held resources (benches, ports, databases, worktrees):", ...resourceLeases.map((l) => `- ${formatLease(l)}`)] : []),
        ...(tasks.length ? ["", "Tasks:", formatTasks(tasks)] : []),
        "",
        "Recent messages:",
        formatLog(readLog(dir, Number(rest[0]) || 15)),
      ].join("\n"),
    );
    break;
  }
  case "playbooks": {
    const dirs = rest[0] === "check" && rest[1] ? [resolve(rest[1])] : playbookDirs(loadConfig(cwd).config);
    const all = listPlaybooks(dirs);
    if (rest[0] !== "check") {
      console.log(all.length ? all.map((p) => `${p.name}: ${p.description} (${p.uses} use(s)${p.lastUsed ? `, last ${p.lastUsed.slice(0, 10)}` : ""})\n  ${p.dir}`).join("\n") : `no playbooks in ${dirs.join(", ")}`);
      break;
    }
    let bad = 0;
    for (const p of all) {
      const c = checkPlaybook(readFileSync(join(p.dir, "SKILL.md"), "utf8"));
      console.log(`${c.errors.length ? "FAIL" : "ok  "} ${p.name}${[...c.errors, ...c.warnings.map((w) => `warning: ${w}`)].map((e) => `\n     ${e}`).join("")}`);
      if (c.errors.length) bad++;
    }
    if (!all.length) console.log(`no playbooks in ${dirs.join(", ")}`);
    process.exit(bad ? 1 : 0);
  }
  case "feedback": {
    const days = Math.max(1, Math.min(365, Number(rest.find((a) => /^\d+$/.test(a)) ?? 30)));
    const r = rest.indexOf("--repo");
    const repo = r >= 0 ? rest[r + 1] : undefined;
    const { signals, sessions } = frictionFromFiles(sessionFiles(join(agentDir(), "sessions"), days), repo, readRunValue, runPhases, runLanes);
    console.log(formatFriction(signals, { days, sessions }));
    break;
  }
  case "web": {
    const w = webCommand(rest, process.env);
    if (w.error !== undefined) {
      console.error(w.error);
      process.exit(2);
    }
    console.log(`Starting pi-web ${w.argv[1].split("@").pop()} (first start downloads it). Terminal pi keeps working alongside; Ctrl+C stops the web UI.`);
    // npx is a .cmd on Windows, which Node starts only through the shell; webCommand allows plain words only
    const r = process.platform === "win32" ? spawnSync(`npx ${w.argv.join(" ")}`, { stdio: "inherit", shell: true }) : spawnSync("npx", w.argv, { stdio: "inherit" });
    if (r.error) console.error(`Could not start npx (${r.error.message}). Is Node.js with npm on PATH?`);
    process.exit(r.status ?? 1);
  }
  case "job":
    process.exit(await jobCli(rest));
  default:
    console.log("usage: ptk doctor [--strict] [--fix] | env | tools | run <name> [args...] | facts [share] | caps [--apply] | demo [dir] | plan <tasks.json> [--script] | leads [n] | playbooks [check [dir]] | feedback [days] [--repo name] | job <start|ls|show|stop|say|wait> | web [pi-web options]");
    process.exit(cmd ? 2 : 0);
}
