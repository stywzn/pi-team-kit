// Jobs: a pi run started from the command line (by Claude Code, a script or CI) and watched from outside.
// A job is pi in the background with a task sheet (brief), acceptance commands and resource holds:
//   <globalDataDir>/jobs/<id>/job.json      what was started (pid, args, holds, accept)
//   <globalDataDir>/jobs/<id>/events.jsonl  pi's event stream, written while it runs (so progress is visible)
//   <globalDataDir>/jobs/<id>/result.json   the verdict after the acceptance commands ran
// The logic is plain functions so it can be tested without pi: the tests point PTK_PI_BIN at a fake pi.
// The prompt never goes through a shell: it is written to pi's stdin, so quotes, newlines and % stay intact.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VAGUE_BRIEF } from "./team.ts";
import { readCards } from "./board.ts";
import { agentDir, globalDataDir, loadConfig } from "./config.ts";
import { realProbe, which, type Probe } from "./env.ts";
import { leaseDir, MAX_LEASE_MIN, newResourceLease, readLeases, removeLeases, resourceConflicts, resourceLeaseConflicts, writeLease, type Lease } from "./leases.ts";

export const JOB_VERSION = 1;

export type JobStatus = "running" | "done" | "failed" | "stopped" | "died";
export type JobVerdict = "pass" | "fail" | "no-accept";

export interface JobRecord {
  id: string;
  name: string;
  /** The task sheet pi was given (a file path; the text is not copied into the record). */
  brief: string;
  /** Where pi runs. */
  cwd: string;
  model?: string;
  thinking?: string;
  tools?: string;
  /** pi's session id: the same one is reused when the job is asked a follow-up. */
  sessionId: string;
  /** Resources this job holds (bench:158, port:8080, repo:D:/dev/x). Wildcards allowed (bench:*). */
  holds: string[];
  /** Commands that prove the job is done; each one runs in cwd after pi stops. */
  accept: string[];
  status: JobStatus;
  startedAt: string;
  endedAt?: string;
  /** The pi process (not the watcher). */
  pid?: number;
  /** The detached watcher that runs pi and then the acceptance commands. */
  watcherPid?: number;
  /** 1 for the first run, 2 for the first follow-up, ... */
  round: number;
  /** The brief did not pass the checks and --force-brief was given. */
  forced?: boolean;
  /** Warnings from the brief check (paths that do not exist, ...). */
  warnings?: string[];
}

export interface AcceptResult {
  cmd: string;
  /** The exit code; null when the command could not be started or was killed. */
  code: number | null;
  /** The last lines of its output. */
  output: string;
  timedOut: boolean;
}

export interface JobResult {
  /** pi's own last words: what it says it did. */
  claimed: string;
  /** What the acceptance commands say. */
  accept: AcceptResult[];
  verdict: JobVerdict;
  /** pi said it was done, but the acceptance commands did not pass. */
  mismatch: boolean;
  /** When the round finished. */
  at: string;
  round: number;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  at?: number;
}

export interface ParsedEvents {
  /** Every tool call pi made, in order. */
  calls: ToolCall[];
  /** pi's last assistant text (what it claims it did). */
  claimed: string;
  /** Every assistant text, in order (used by `job show`). */
  texts: string[];
  /** What happened, in order: tool calls and pi's own words. */
  notes: { kind: "call" | "text"; text: string; at?: number }[];
}

// ---------- where the jobs live ----------

export const jobsRoot = (dataDir: string) => join(dataDir, "jobs");
export const jobDir = (dataDir: string, id: string) => join(dataDir, "jobs", id);

/** A short id that sorts by time and is safe as a file name. */
export function newJobId(now = Date.now()): string {
  return `job-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function readJob(dir: string): JobRecord | undefined {
  try {
    const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as JobRecord;
    return job && typeof job.id === "string" ? job : undefined;
  } catch {
    return undefined;
  }
}

export function writeJob(dir: string, job: JobRecord): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
}

export function readResult(dir: string): JobResult | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as JobResult;
  } catch {
    return undefined;
  }
}

export function writeResult(dir: string, result: JobResult): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 2) + "\n");
}

/** Keep the previous round's verdict: result.json becomes result.1.json, result.2.json, ... */
export function archiveResult(dir: string, round: number): void {
  const file = join(dir, "result.json");
  if (!existsSync(file)) return;
  const target = join(dir, `result.${Math.max(1, round - 1)}.json`);
  // A rename onto an existing file is refused on Windows, and a file that was just written can still be locked
  // (a scanner, an encrypted volume): fall back to a copy, which is all the archive is for.
  try {
    renameSync(file, target);
    return;
  } catch {
    /* fall through to the copy */
  }
  try {
    writeFileSync(target, readFileSync(file, "utf8"));
    rmSync(file, { force: true });
  } catch {
    /* the old verdict is a convenience, never a reason to fail a round */
  }
}

/** The verdict of the round that is on now; an earlier round's verdict is not this round's answer. */
export function currentResult(job: JobRecord, result: JobResult | undefined): JobResult | undefined {
  return result && (result.round ?? 1) >= (job.round ?? 1) ? result : undefined;
}

/** Every job on this machine, newest first. */
export function listJobs(dataDir: string): JobRecord[] {
  const dir = jobsRoot(dataDir);
  if (!existsSync(dir)) return [];
  const out: JobRecord[] = [];
  for (const id of readdirSync(dir)) {
    const job = readJob(join(dir, id));
    if (job) out.push(job);
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
}

// ---------- the events pi writes ----------

/**
 * Read pi's JSON event stream. The last tool call and the last assistant text are what a watcher needs:
 * "is it working, and what does it say it did".
 */
export function parseEvents(text: string): ParsedEvents {
  const calls: ToolCall[] = [];
  const texts: string[] = [];
  const notes: { kind: "call" | "text"; text: string; at?: number }[] = [];
  const seen = new Set<string>();
  let claimed = "";
  let stamp: number | undefined;
  const addCall = (name: string, args: unknown, at: number | undefined, id: string | undefined) => {
    if (!name) return;
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    const call: ToolCall = { name, args: (args && typeof args === "object" ? args : {}) as Record<string, unknown>, at };
    calls.push(call);
    notes.push({ kind: "call", text: `${name}: ${summarizeCall(call)}`, at });
  };
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue; // a half-written line at the end of the file
    }
    const message = ev.message as { role?: string; timestamp?: number; content?: unknown } | undefined;
    if (message && typeof message.timestamp === "number") stamp = message.timestamp;
    const update = ev.assistantMessageEvent as { type?: string; toolCall?: { id?: string; name?: string; arguments?: unknown } } | undefined;
    if (ev.type === "message_update" && update?.type === "toolcall_end" && update.toolCall) {
      addCall(update.toolCall.name ?? "", update.toolCall.arguments, stamp, update.toolCall.id);
      continue;
    }
    if (ev.type !== "message_end" || message?.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const parts: string[] = [];
    for (const item of content) {
      const c = item as { type?: string; text?: string; name?: string; arguments?: unknown; id?: string };
      if (c.type === "toolCall") addCall(c.name ?? "", c.arguments, message.timestamp, c.id);
      else if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
    }
    if (parts.length) {
      texts.push(parts.join(""));
      claimed = parts.join("");
      notes.push({ kind: "text", text: claimed, at: message.timestamp });
    }
  }
  return { calls, claimed, texts, notes };
}

export function readEvents(dir: string): ParsedEvents {
  try {
    return parseEvents(readFileSync(join(dir, "events.jsonl"), "utf8"));
  } catch {
    return { calls: [], claimed: "", texts: [], notes: [] };
  }
}

/** The argument of a tool call that says what it did: the command, the path, the query. */
export function summarizeCall(call: ToolCall): string {
  const args = call.args ?? {};
  const pick = (keys: string[]) => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const text = pick(["command", "path", "file", "pattern", "query", "url", "text"]) || Object.values(args).find((v) => typeof v === "string") || "";
  const one = String(text).split(/\r?\n/)[0].trim();
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}

/** The last thing pi did: "bash: pytest tests -q". */
export function lastAction(events: ParsedEvents): { text: string; at?: number } | undefined {
  const call = events.calls[events.calls.length - 1];
  if (!call) return undefined;
  const summary = summarizeCall(call);
  return { text: summary ? `${call.name}: ${summary}` : call.name, at: call.at };
}

// ---------- the task sheet ----------

const ACCEPT_SECTION = /(^|\n)\s*(#{1,6}\s*)?(done when|done-when|definition of done|acceptance criteria|acceptance|完成标准|完成条件|验收标准|验收)(?![a-z])/im;

/** Does the task sheet say what "done" means? */
export function hasAcceptanceSection(text: string): boolean {
  return ACCEPT_SECTION.test(text);
}

const ABS_PATH = /(^|[\s"'`(\[])((?:[A-Za-z]:[\\/]|\/)[^\s"'`)\],;]*)/g;

/** Absolute paths the task sheet mentions that are not on this machine. */
export function missingPaths(text: string, exists: (p: string) => boolean, posixPaths = process.platform !== "win32"): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ABS_PATH)) {
    const raw = (m[2] ?? "").replace(/[.,;:]+$/, "");
    if (!raw || raw.length < 3) continue;
    if (!/^[A-Za-z]:[\\/]/.test(raw) && !posixPaths) continue; // "/tmp/x" is not a local path on Windows
    if (exists(raw)) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out.slice(0, 10);
}

export interface BriefCheck {
  /** Why the job may not start (each line says what to fix). */
  problems: string[];
  /** What is odd but not fatal (a path that does not exist yet, ...). */
  warnings: string[];
}

/**
 * Check the task sheet before pi starts: it must say what "done" means (an acceptance command or a
 * section in the sheet), it must not leave the worker guessing, and the paths it names are listed
 * (a path that does not exist yet is only a warning: it may be a file to create).
 */
export function checkBrief(text: string, accept: string[], exists: (p: string) => boolean = (p) => existsSync(p)): BriefCheck {
  const problems: string[] = [];
  const warnings: string[] = [];
  const body = String(text ?? "");
  if (!body.trim()) problems.push("the task sheet is empty: say what to do and what \"done\" means");
  if (!accept.length && !hasAcceptanceSection(body))
    problems.push('no acceptance: give --accept "<command that proves it>" (it runs after pi stops) or a "Done when" / "验收" / "完成标准" section in the task sheet');
  const vague = VAGUE_BRIEF.exec(body);
  if (vague) problems.push(`"${vague[0]}" leaves the worker guessing. Say exactly what to do, or leave it out.`);
  for (const p of missingPaths(body, exists)) warnings.push(`"${p}" does not exist on this machine (fine when the job creates it)`);
  return { problems, warnings };
}

// ---------- the verdict ----------

/** Does pi's own last words claim the job is done? */
export function claimsDone(text: string): boolean {
  return /\b(done|completed|complete|finished|pass(es|ed)?|success(ful)?)\b|完成|已完成|全部通过|搞定/i.test(String(text ?? ""));
}

/**
 * The verdict comes from the acceptance commands, not from what pi says. When pi says it is done and the
 * commands do not pass, the job failed and the mismatch is recorded.
 */
export function decideVerdict(results: AcceptResult[], claimed: string): { verdict: JobVerdict; mismatch: boolean } {
  if (!results.length) return { verdict: "no-accept", mismatch: false };
  const failed = results.some((r) => r.code !== 0);
  if (!failed) return { verdict: "pass", mismatch: false };
  return { verdict: "fail", mismatch: claimsDone(claimed) };
}

// ---------- status ----------

/** Is the pi process of this job still there? */
export function pidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** running / done / failed / stopped / died. A job without a result whose process is gone died. */
export function statusOf(job: JobRecord, result: JobResult | undefined, alive = pidAlive(job.pid) || pidAlive(job.watcherPid)): JobStatus {
  if (job.status === "stopped") return "stopped";
  // A verdict written before `job say` started the next round says nothing about this round.
  const current = currentResult(job, result);
  if (current) return current.verdict === "fail" ? "failed" : "done";
  // pi is gone but the watcher still runs (the acceptance commands): the job is not dead yet.
  return alive ? "running" : "died";
}

export function elapsedMs(job: JobRecord, now = Date.now()): number {
  const from = Date.parse(job.startedAt);
  if (!Number.isFinite(from)) return 0;
  const to = job.endedAt ? Date.parse(job.endedAt) : now;
  return Math.max(0, to - from);
}

/** "40s", "3m", "1h20m". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ""}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
}

/** "just now", "40s ago", "3m ago". */
export function formatAgo(ms: number): string {
  if (ms < 5000) return "just now";
  return `${formatDuration(ms)} ago`;
}

// ---------- finding and starting pi ----------

export interface PiCommand {
  /** The program to run. */
  command: string;
  /** Its arguments, before the job's own flags. */
  args: string[];
}

const JS_FILE = /\.(mjs|cjs|js)$/i;

/** How pi is started here: node and the script, never cmd.exe with a long prompt in it. */
export function commandFor(bin: string): PiCommand {
  if (JS_FILE.test(bin)) return { command: process.execPath, args: [bin] };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    // The launcher next to pi.cmd (the managed install) is a node script: run it with node.
    const dir = bin.slice(0, Math.max(bin.lastIndexOf("\\"), bin.lastIndexOf("/")));
    const launcher = dir ? join(dir, "pi-launcher.js") : "";
    if (launcher && existsSync(launcher)) return { command: process.execPath, args: [launcher] };
    // Otherwise the .cmd points at the script it runs; find it and run that with node.
    try {
      const text = readFileSync(bin, "utf8");
      const m = text.match(/"([^"]+\.(?:mjs|cjs|js))"/i);
      if (m && existsSync(m[1])) return { command: process.execPath, args: [m[1]] };
    } catch {
      /* fall through */
    }
  }
  return { command: bin, args: [] };
}

/** The pi launcher on PATH (Windows: the .cmd before the extension-less shell script). */
export function findPi(probe: Probe): string | undefined {
  const dirs = [...(probe.env.PATH ?? "").split(probe.platform === "win32" ? ";" : ":").filter(Boolean), ...probe.extraBin];
  const exts = probe.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, "pi" + ext);
      if (probe.exists(full)) return full;
    }
  }
  return undefined;
}

/** The pi to run: PTK_PI_BIN first (the tests use a fake), then pi on PATH, then the managed install. */
export function resolvePi(env: NodeJS.ProcessEnv = process.env, probe?: Probe): PiCommand | undefined {
  const override = env.PTK_PI_BIN?.trim();
  if (override) return commandFor(override);
  const p = probe ?? realProbe(process.cwd(), undefined, [join(agentDir(env), "bin")]);
  const found = findPi(p);
  if (found) return commandFor(found);
  try {
    const root = join(agentDir(env), "install");
    const version = readFileSync(join(root, "current-version"), "utf8").trim();
    const cli = join(root, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    if (existsSync(cli)) return { command: process.execPath, args: [cli] };
  } catch {
    /* no managed install */
  }
  return undefined;
}

/** The flags a job runs pi with. The prompt itself goes through stdin, never through the shell. */
export function piArgs(job: JobRecord): string[] {
  const args = ["--mode", "json", "--session-id", job.sessionId];
  if (job.model) args.push("--model", job.model);
  if (job.thinking) args.push("--thinking", job.thinking);
  if (job.tools) args.push("--tools", job.tools);
  if (job.name) args.push("--name", job.name);
  return args;
}

// ---------- the acceptance commands ----------

/** The shell the acceptance commands run in: bash where there is one, cmd.exe on Windows without it. */
export function findShell(probe: Probe): { command: string; args: string[] } {
  const bash = which(probe, "bash");
  if (bash) return { command: bash, args: ["-c"] };
  if (process.platform === "win32") {
    // Forward slashes: a Windows path written with backslashes in a string literal loses them ("Git\bin" is "Git" + \b).
    const git = [process.env.GIT_EXEC_PATH, "C:/Program Files/Git/bin", "C:/Program Files (x86)/Git/bin"].filter(Boolean) as string[];
    for (const dir of git) {
      const full = join(dir, "bash.exe");
      if (existsSync(full)) return { command: full, args: ["-c"] };
    }
    return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c"] };
  }
  return { command: "/bin/sh", args: ["-c"] };
}

/** Run the acceptance commands one after another; each one has a timeout of its own. */
export function runAcceptCommands(cmds: string[], cwd: string, timeoutSec: number, env: NodeJS.ProcessEnv = process.env): AcceptResult[] {
  const shell = findShell(realProbe(cwd, undefined, [join(agentDir(env), "bin")]));
  const out: AcceptResult[] = [];
  for (const cmd of cmds) {
    const r = spawnSync(shell.command, [...shell.args, cmd], {
      cwd,
      encoding: "utf8",
      timeout: Math.max(1, timeoutSec) * 1000,
      env,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    const timedOut = Boolean(r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
    out.push({ cmd, code: r.status === null || r.status === undefined ? null : r.status, output: text.slice(-2000), timedOut });
  }
  return out;
}

// ---------- the resource holds ----------

/** The owner id of a job's holds: the lease files are named after it. */
export const jobOwner = (id: string) => `job:${id}`;

/** The jobs whose pi is still running: their holds are in force. */
export function runningJobOwners(dataDir: string = globalDataDir()): Set<string> {
  const out = new Set<string>();
  for (const job of listJobs(dataDir)) if (statusOf(job, readResult(jobDir(dataDir, job.id))) === "running") out.add(jobOwner(job.id));
  return out;
}

/** Every lease in force: the running leads' and the running jobs'. */
export function liveLeases(dataDir: string = globalDataDir()): Lease[] {
  const board = join(dataDir, "board");
  // Who is alive: the lead sessions with a card on the board, and the jobs whose process is still there. Passing
  // an empty set here once made a job blind to a bench a team run or a lead already held.
  return readLeases(leaseDir(board), new Set(readCards(board).map((c) => c.owner)), Date.now(), runningJobOwners(dataDir));
}

/** Take the resources a job holds. Throws with the names and holders when one is already held. */
export function takeHolds(dataDir: string, job: JobRecord): void {
  if (!job.holds.length) return;
  const dir = leaseDir(join(dataDir, "board"));
  const owner = jobOwner(job.id);
  // A round that starts again (job say) keeps what the job already holds.
  const mine = liveLeases(dataDir).filter((l) => l.owner === owner && l.kind === "resource");
  const wanted = job.holds.filter((h) => !mine.some((l) => (l.resources ?? []).some((r) => resourceConflicts(r, h))));
  if (!wanted.length) return;
  const held = resourceLeaseConflicts(liveLeases(dataDir), owner, wanted);
  if (held.length)
    throw new Error(
      `These resources are already in use:\n${held.map((l) => `- ${l.lead} holds ${(l.resources ?? []).join(", ")} (${l.reason || "no reason given"})`).join("\n")}\n` +
        "Wait for it, or use another one.",
    );
  // The holder's process is what keeps a lease in force (a dead job holds nothing); the time limit is only a net.
  const lease = newResourceLease({ owner, lead: job.name, resources: wanted, reason: `job ${job.id}: ${job.brief}` }, MAX_LEASE_MIN, Date.now(), MAX_LEASE_MIN);
  writeLease(dir, lease);
  // Two starts at the same moment: the earlier lease wins, the later one takes its own back and says who holds it.
  const raced = resourceLeaseConflicts(liveLeases(dataDir), owner, wanted).filter((l) => l.at < lease.at || (l.at === lease.at && l.id < lease.id));
  if (raced.length) {
    removeLeases(dir, owner, (l) => l.id === lease.id);
    throw new Error(`These resources were taken a moment ago: ${raced.map((l) => `${l.lead} holds ${(l.resources ?? []).join(", ")}`).join("; ")}. Wait for them, or use others.`);
  }
}

/** Give the resources back: the job is done with them. */
export function releaseHolds(dataDir: string, jobId: string): void {
  try {
    removeLeases(leaseDir(join(dataDir, "board")), jobOwner(jobId), (l) => l.kind === "resource");
  } catch {
    /* a lease left behind expires by itself */
  }
}

// ---------- one round: pi runs, then the acceptance commands ----------

export interface RoundOptions {
  dataDir: string;
  job: JobRecord;
  /** What pi is told this round. */
  prompt: string;
  /** 1 for the first run, 2 for the first follow-up, ... */
  round: number;
  /** Timeout of one acceptance command. */
  acceptTimeoutSec?: number;
}

/**
 * Run one round: pi in the background with its event stream on disk, then the acceptance commands in the job's
 * folder, then the verdict. The events are written while pi runs, so a watcher sees progress before the end.
 */
export async function runRound(opts: RoundOptions): Promise<JobResult | undefined> {
  const { dataDir, job, prompt, round } = opts;
  const dir = jobDir(dataDir, job.id);
  mkdirSync(dir, { recursive: true });
  if (readJob(dir)?.status === "stopped") return undefined;
  const pi = resolvePi();
  const acceptTimeout = opts.acceptTimeoutSec ?? loadConfig(job.cwd).config.guard.testTimeoutSec;
  if (!pi) {
    // Nothing will run, so nothing may keep holding a bench.
    releaseHolds(dataDir, job.id);
    const result: JobResult = { claimed: "pi was not found on this machine", accept: [], verdict: "fail", mismatch: false, at: new Date().toISOString(), round };
    writeResult(dir, result);
    finishJob(dataDir, job, "failed", result);
    return result;
  }
  const child = spawn(pi.command, [...pi.args, ...piArgs(job)], {
    cwd: job.cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32", // its own process group, so stopping it stops what it started
    windowsHide: true,
  });
  // The record on disk is newer than the one this round was started with (start and say write watcherPid):
  // writing the old one back would erase it, and a job in its acceptance phase would look dead.
  const job2: JobRecord = { ...(readJob(dir) ?? job), pid: child.pid, round, status: "running" };
  writeJob(dir, job2);
  job.pid = child.pid;
  job.round = round;
  const events = join(dir, "events.jsonl");
  const errors = join(dir, "events.err.log");
  const out = child.stdout;
  const err = child.stderr;
  out?.on("data", (d: Buffer) => {
    try {
      appendFileSync(events, d);
    } catch {
      /* the events are a convenience: never kill the run for them */
    }
  });
  err?.on("data", (d: Buffer) => {
    try {
      appendFileSync(errors, d);
    } catch {
      /* ignore */
    }
  });
  try {
    child.stdin?.end(prompt.endsWith("\n") ? prompt : `${prompt}\n`);
  } catch {
    /* pi may have closed stdin already */
  }
  const code = await new Promise<number | null>((resolveExit) => {
    child.on("error", () => resolveExit(null));
    child.on("exit", (c) => resolveExit(c));
  });
  // Stopped on purpose: no verdict, no acceptance run (what it was asked to prove is no longer the question).
  if (readJob(dir)?.status === "stopped") {
    releaseHolds(dataDir, job.id);
    return undefined;
  }
  let raw = "";
  try {
    raw = readFileSync(events, "utf8");
  } catch {
    raw = ""; // pi wrote nothing (it could not start): the failure is the verdict
  }
  const parsed = parseEvents(raw);
  const accept = runAcceptCommands(job.accept, job.cwd, acceptTimeout);
  const { verdict, mismatch } = decideVerdict(accept, parsed.claimed);
  const result: JobResult = { claimed: parsed.claimed, accept, verdict, mismatch, at: new Date().toISOString(), round };
  if (round > 1) archiveResult(dir, round);
  writeResult(dir, result);
  finishJob(dataDir, job2, verdict === "fail" ? "failed" : "done", result);
  releaseHolds(dataDir, job.id);
  return result;
}

function finishJob(dataDir: string, job: JobRecord, status: JobStatus, result: JobResult): void {
  const dir = jobDir(dataDir, job.id);
  const current = readJob(dir) ?? job;
  if (current.status === "stopped") return; // stopping it wins over the round's own verdict
  writeJob(dir, { ...current, status, endedAt: new Date().toISOString(), pid: current.pid, round: result.round });
}

/** Stop a running job: the whole process tree, so what pi started stops too. */
export function killJobTree(pid: number): boolean {
  if (!pidAlive(pid)) return false;
  if (process.platform === "win32") {
    const r = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
    return r.status === 0;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return false;
    }
  }
  return true;
}

/** Stop the jobs that hold a resource (the pattern may be a group: bench:*). */
export function stopJobsHolding(dataDir: string, pattern: string): string[] {
  const stopped: string[] = [];
  for (const job of listJobs(dataDir)) {
    const holds = job.holds ?? [];
    if (!holds.some((h) => resourceConflicts(h, pattern))) continue;
    if (stopJob(dataDir, job).killed) stopped.push(job.id);
  }
  return stopped;
}

/**
 * Stop one job: kill its process tree and give its resources back. A verdict that was written meanwhile wins over
 * "stopped": the round ended on its own, and saying it was stopped would be untrue.
 */
export function stopJob(dataDir: string, job: JobRecord): { stopped: boolean; killed: boolean } {
  const dir = jobDir(dataDir, job.id);
  const current = readJob(dir) ?? job;
  if (statusOf(current, readResult(dir)) !== "running") return { stopped: false, killed: false };
  // Marked stopped before the kill: the watcher then ends the round with no verdict (what it was asked to prove is
  // no longer the question), instead of writing one a moment after the process was killed.
  writeJob(dir, { ...current, status: "stopped", endedAt: new Date().toISOString() });
  const killed = killJobTree(current.pid ?? 0);
  // Then the watcher: once pi has exited it is the one running the acceptance commands, and those must stop too
  // (otherwise they keep using the resources that were just given back).
  const watcherKilled = killJobTree(current.watcherPid ?? 0);
  releaseHolds(dataDir, job.id);
  return { stopped: true, killed: killed || watcherKilled };
}

// ---------- what a watcher sees ----------

/** The prompt of a round is a file: pi is told what to do without it going through a shell. */
export const promptFile = (dir: string, round: number) => join(dir, `prompt-${round}.txt`);

export function writePrompt(dir: string, round: number, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(promptFile(dir, round), text.endsWith("\n") ? text : `${text}\n`);
}

export function readPrompt(dir: string, round: number): string {
  try {
    return readFileSync(promptFile(dir, round), "utf8");
  } catch {
    return "";
  }
}

/** One line per job: id, name, status, how long, what it did last, what it holds, how it ended. */
export function formatJobLine(job: JobRecord, result: JobResult | undefined, events: ParsedEvents, now = Date.now()): string {
  const status = statusOf(job, result);
  const action = lastAction(events);
  const age = action?.at ? now - action.at : undefined;
  const last = action ? `${action.text}${age !== undefined ? ` · ${formatAgo(age)}` : ""}` : "-";
  const holds = job.holds?.length ? job.holds.join(",") : "-";
  const current = currentResult(job, result);
  const verdict = current ? current.verdict : status === "running" ? "..." : "-";
  return [job.id, job.name || "-", status, formatDuration(elapsedMs(job, now)), last, `holds:${holds}`, `verdict:${verdict}`].join("  ");
}

/** The details of one job: what it is, what it did, how it ended. */
export function formatJobDetail(job: JobRecord, result: JobResult | undefined, events: ParsedEvents, now = Date.now()): string {
  const status = statusOf(job, result);
  const lines = [
    `${job.id}  ${job.name || "(no name)"}`,
    `status: ${status}   started ${job.startedAt}${job.endedAt ? `   ended ${job.endedAt}` : ""}   took ${formatDuration(elapsedMs(job, now))}`,
    `folder: ${job.cwd}`,
    `model: ${job.model || "(pi's default)"}   thinking: ${job.thinking || "(default)"}   tools: ${job.tools || "(default)"}   round: ${job.round}`,
    `holds: ${job.holds?.length ? job.holds.join(", ") : "(none)"}`,
    `accept: ${job.accept?.length ? job.accept.join(" | ") : "(none: nothing is checked)"}`,
  ];
  if (job.forced) lines.push("the task sheet did not pass the checks and was started anyway (--force-brief)");
  if (job.warnings?.length) lines.push(...job.warnings.map((w) => `warning: ${w}`));
  const action = lastAction(events);
  if (action) lines.push(`last action: ${action.text}${action.at ? ` (${formatAgo(now - action.at)})` : ""}`);
  const current = currentResult(job, result);
  if (result && !current) lines.push(`(the verdict of round ${result.round} is kept as result.${result.round}.json; this round has none yet)`);
  if (current) {
    lines.push(`verdict: ${current.verdict}${current.mismatch ? "  (pi said it was done, but the acceptance commands did not pass)" : ""}`);
    if (current.claimed) lines.push(`pi said: ${current.claimed.trim().split(/\r?\n/).slice(0, 3).join(" ")}`);
    for (const a of current.accept) lines.push(`  ${a.code === 0 ? "ok  " : "fail"} ${a.cmd} -> exit ${a.code ?? "?"}${a.timedOut ? " (timed out)" : ""}${a.output ? `\n       ${a.output.split(/\r?\n/).slice(-3).join("\n       ")}` : ""}`);
  }
  return lines.join("\n");
}

/** One line per event: what pi did, and when. */
export function formatEventNotes(events: ParsedEvents, limit = 10): string[] {
  return events.notes
    .slice(-Math.max(1, limit))
    .map((n) => `${n.at ? new Date(n.at).toISOString().slice(11, 19) : "--:--:--"}  ${n.kind === "text" ? `pi: ${n.text.trim().split(/\r?\n/)[0].slice(0, 160)}` : n.text}`);
}
