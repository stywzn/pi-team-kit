// ptk job: pi started from the command line, watched from outside. No model tokens: PTK_PI_BIN points at
// test/fixtures/fake-pi.mjs, which speaks pi's JSON event stream and decides what to do from its prompt.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  archiveResult,
  checkBrief,
  currentResult,
  decideVerdict,
  formatJobLine,
  hasAcceptanceSection,
  jobDir,
  jobOwner,
  lastAction,
  liveLeases,
  parseEvents,
  pidAlive,
  readJob,
  readPrompt,
  readResult,
  runRound,
  statusOf,
  takeHolds,
  writeJob,
  writePrompt,
  type AcceptResult,
  type JobRecord,
} from "../lib/jobs.ts";
import { resourceConflicts, resourceLeaseConflicts, leaseDir, newResourceLease, writeLease } from "../lib/leases.ts";
import { writeCard } from "../lib/board.ts";

const FAKE_PI = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const PTK = fileURLToPath(new URL("../bin/ptk.ts", import.meta.url));

/** A throwaway machine: the ptk data dir, a work folder, and a one-file check the acceptance command runs. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "ptk-job-"));
  const agent = join(root, "agent");
  const data = join(agent, "ptk");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  // `node check.mjs` is plain words in every shell (a quoted -e argument is not: cmd.exe and sh read it differently)
  writeFileSync(join(work, "check.mjs"), 'import { readFileSync } from "node:fs";\ntry {\n  process.exit(readFileSync("hello.txt", "utf8").includes("hi") ? 0 : 1);\n} catch {\n  process.exit(1);\n}\n');
  const brief = (text: string) => {
    const file = join(root, "brief.txt");
    writeFileSync(file, text);
    return file;
  };
  return { root, agent, data, work, brief };
}

let counter = 0;
/** A job record as `ptk job start` writes it. */
function record(s: ReturnType<typeof sandbox>, over: Partial<JobRecord> = {}): JobRecord {
  const id = over.id ?? `job-test-${++counter}`;
  const job: JobRecord = {
    id,
    name: over.name ?? id,
    brief: join(s.root, "brief.txt"),
    cwd: over.cwd ?? s.work,
    sessionId: id,
    holds: [],
    accept: ["node check.mjs"],
    status: "running",
    startedAt: new Date().toISOString(),
    round: 1,
    ...over,
  };
  writeJob(jobDir(s.data, id), job);
  return job;
}

function ptk(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [PTK, ...args], { encoding: "utf8", timeout: 120_000, env: { ...process.env, ...env } });
}

// ---------- the task sheet ----------

test("a task sheet without acceptance, or with placeholder words, is refused; a named path that is missing is only a warning", () => {
  const missing = () => false;
  const noAccept = checkBrief("Rename the folder and tidy the files up.", [], missing);
  assert.match(noAccept.problems.join("\n"), /no acceptance/);
  assert.equal(checkBrief("Write hello.txt.\nDone when: it says hi", [], missing).problems.length, 0, "a Done-when section is acceptance");
  assert.ok(hasAcceptanceSection("## 验收标准\n- 跑通"), "a Chinese section counts too");
  assert.match(checkBrief("Write hello.txt.\n完成标准：文本里有 hi", [], missing).problems.join(), /^$/, "no problem for a Chinese section");
  const vague = checkBrief("Write hello.txt and handle edge cases.\nDone when: it says hi", [], missing);
  assert.match(vague.problems.join(), /leaves the worker guessing/);
  assert.match(checkBrief("Fix it, details TBD.", [], missing).problems.join(), /"TBD" leaves the worker guessing/);
  const warn = checkBrief("Write hello.txt next to D:\\nope\\nowhere.txt.\nDone when: it says hi", [], missing);
  assert.deepEqual(warn.problems, []);
  assert.match(warn.warnings.join(), /D:\\nope\\nowhere\.txt" does not exist/, "a missing path is a warning: the job may create it");
  assert.deepEqual(checkBrief("Write hello.txt.\nDone when: it says hi", [], (p) => p === "D:/x").problems, []);
});

// ---------- resources ----------

test("holds collide exactly and through a group; a job that is gone holds nothing", () => {
  assert.ok(resourceConflicts("bench:158", "bench:158"));
  assert.ok(resourceConflicts("bench:*", "bench:158"), "bench:* holds every bench");
  assert.ok(resourceConflicts("bench:158", "bench:*"), "and the other way round: a job asking for the group is refused");
  assert.ok(resourceConflicts("BENCH:158", "bench:158"), "names compare without case");
  assert.ok(!resourceConflicts("bench:158", "bench:159"), "two benches are two resources");
  assert.ok(!resourceConflicts("bench:158", "repo:D:/dev/x"));

  const s = sandbox();
  const first = record(s, { holds: ["bench:158"], pid: process.pid });
  takeHolds(s.data, first);
  assert.equal(liveLeases(s.data).filter((l) => l.kind === "resource").length, 1, "the hold is a lease, not a copy in the job file");
  const second = record(s, { holds: ["bench:158"], pid: process.pid });
  assert.throws(() => takeHolds(s.data, second), /already in use[\s\S]*holds bench:158/, "a second job on the same bench is refused");
  assert.throws(() => takeHolds(s.data, record(s, { holds: ["bench:*"], pid: process.pid })), /already in use/, "bench:* collides with bench:158");
  takeHolds(s.data, record(s, { holds: ["bench:159"], pid: process.pid })); // another bench is free
  // The holder dies: its lease is in force only while its process is there.
  writeJob(jobDir(s.data, first.id), { ...first, pid: 0 });
  assert.deepEqual(liveLeases(s.data).filter((l) => l.kind === "resource").length, 1, "only the live holder's lease is in force");
  takeHolds(s.data, record(s, { holds: ["bench:158"], pid: process.pid })); // now it is free again
});

// ---------- a round ----------

test("the acceptance commands decide the verdict, not what pi says: pass, and a claim that does not hold up", async () => {
  process.env.PTK_PI_BIN = FAKE_PI;
  const s = sandbox();
  const ok = record(s, { cwd: s.work });
  writePrompt(jobDir(s.data, ok.id), 1, "Write hello.txt with hi.\nDone when: hello.txt says hi");
  const passed = await runRound({ dataDir: s.data, job: ok, prompt: readPrompt(jobDir(s.data, ok.id), 1), round: 1 });
  assert.equal(passed?.verdict, "pass");
  assert.equal(passed?.mismatch, false);
  assert.match(passed?.claimed ?? "", /Done/);
  assert.equal(passed?.accept.length, 1);
  assert.equal(passed?.accept[0].code, 0);
  assert.equal(statusOf(readJob(jobDir(s.data, ok.id))!, passed), "done");
  assert.equal(existsSync(join(s.work, "hello.txt")), true);
  assert.deepEqual(liveLeases(s.data).filter((l) => l.kind === "resource"), [], "the hold is given back when the round ends");

  // pi says everything is done and writes nothing: the mismatch is recorded.
  rmSync(join(s.work, "hello.txt"), { force: true });
  const liar = record(s, { cwd: s.work, accept: ["node check.mjs"] });
  writePrompt(jobDir(s.data, liar.id), 1, "FAIL: say hello.txt is written.\nDone when: hello.txt says hi");
  const failed = await runRound({ dataDir: s.data, job: liar, prompt: readPrompt(jobDir(s.data, liar.id), 1), round: 1 });
  assert.equal(failed?.verdict, "fail");
  assert.equal(failed?.mismatch, true, "pi claimed it was done");
  assert.equal(failed?.accept[0].code, 1);
  assert.equal(statusOf(readJob(jobDir(s.data, liar.id))!, failed), "failed");
});

test("a job whose process is gone without a result died; one with no acceptance is no-accept", () => {
  const s = sandbox();
  const dead = record(s, { pid: 0 });
  assert.equal(statusOf(readJob(jobDir(s.data, dead.id))!, undefined), "died");
  assert.equal(pidAlive(process.pid), true);
  assert.equal(statusOf(record(s, { pid: process.pid }), undefined), "running");
  assert.deepEqual(decideVerdict([], "done"), { verdict: "no-accept", mismatch: false });
  const soft: AcceptResult[] = [{ cmd: "x", code: 0, output: "", timedOut: false }];
  assert.deepEqual(decideVerdict(soft, "I did not finish"), { verdict: "pass", mismatch: false });
  assert.deepEqual(decideVerdict([{ cmd: "x", code: 2, output: "boom", timedOut: false }], "everything passes"), { verdict: "fail", mismatch: true });
  // pi has exited but the watcher is still running the acceptance commands: that is not a dead job.
  const between = record(s, { pid: 0, watcherPid: process.pid });
  assert.equal(statusOf(between, undefined), "running");
  assert.equal(statusOf({ ...between, watcherPid: 0 }, undefined), "died");
  const verdict = { claimed: "done", accept: soft, verdict: "pass" as const, mismatch: false, at: new Date().toISOString(), round: 1 };
  assert.equal(statusOf(between, verdict), "done", "the verdict wins over the watcher still running");
});

test("a follow-up round keeps pi's session and archives the round before it; a running job refuses one", async () => {
  process.env.PTK_PI_BIN = FAKE_PI;
  const s = sandbox();
  const log = join(s.root, "pi.log");
  process.env.PTK_FAKE_PI_LOG = log;
  try {
    const job = record(s, { cwd: s.work });
    const dir = jobDir(s.data, job.id);
    writePrompt(dir, 1, "Write hello.txt with hi.\nDone when: hello.txt says hi");
    await runRound({ dataDir: s.data, job, prompt: readPrompt(dir, 1), round: 1 });
    writePrompt(dir, 2, "Now also say bye.");
    const again = { ...job, round: 2 };
    await runRound({ dataDir: s.data, job: again, prompt: readPrompt(dir, 2), round: 2 });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; prompt: string });
    assert.equal(calls.length, 2);
    const sessionOf = (a: string[]) => a[a.indexOf("--session-id") + 1];
    assert.equal(sessionOf(calls[1].args), sessionOf(calls[0].args), "the follow-up continues the same pi session");
    assert.equal(sessionOf(calls[1].args), job.sessionId);
    assert.match(calls[1].prompt, /also say bye/);
    assert.equal(existsSync(join(dir, "result.1.json")), true, "the previous round's verdict is kept");
    assert.equal(existsSync(join(dir, "result.json")), true);

    // Refused while it runs (through the command, with a job whose process is this test's own).
    const running = record(s, { pid: process.pid });
    const refused = ptk(["job", "say", running.id, "are you there?"], { PI_CODING_AGENT_DIR: s.agent });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /still running/);
  } finally {
    delete process.env.PTK_FAKE_PI_LOG;
  }
});

// ---------- the last action ----------

test("the last action comes from pi's event stream: the tool it called, with what it was", () => {
  const at = Date.now() - 40_000;
  const events = [
    JSON.stringify({ type: "agent_start" }),
    JSON.stringify({ type: "message_start", message: { role: "assistant", content: [], timestamp: at } }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "a", name: "read", arguments: { path: "src/app.py" } } } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: { path: "src/app.py" } }], timestamp: at } }),
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "b", name: "bash", arguments: { command: "pytest tests -q" } } } }),
  ].join("\n");
  const parsed = parseEvents(events);
  assert.equal(parsed.calls.length, 2, "a tool call seen twice (update and message_end) counts once");
  const last = lastAction(parsed);
  assert.equal(last?.text, "bash: pytest tests -q");
  assert.equal(last?.at, at, "the assistant message that made the call carries the time");
  const s = sandbox();
  const job = record(s, { name: "suite", holds: ["bench:1"] });
  const line = formatJobLine(job, { claimed: "done", accept: [], verdict: "fail", mismatch: true, at: new Date().toISOString(), round: 1 }, parsed, Date.now());
  assert.match(line, /^job-test-\d+  suite  failed  \d+s  bash: pytest tests -q · 40s ago  holds:bench:1  verdict:fail$/);
  assert.equal(parseEvents("not json\n{\"type\":\"agent_start\"}\n").calls.length, 0, "a half-written line is skipped, not fatal");
});

// ---------- the command: exit codes ----------

test("ptk job wait exits 0 when every verdict passed, 1 otherwise, 124 on timeout", () => {
  const s = sandbox();
  const env = { PI_CODING_AGENT_DIR: s.agent };
  const done = record(s, { id: "job-w-pass", pid: 0 });
  writeFileSync(join(jobDir(s.data, done.id), "result.json"), JSON.stringify({ claimed: "done", accept: [], verdict: "pass", mismatch: false, at: new Date().toISOString(), round: 1 }));
  assert.equal(ptk(["job", "wait", done.id], env).status, 0);
  const bad = record(s, { id: "job-w-fail", pid: 0 });
  writeFileSync(join(jobDir(s.data, bad.id), "result.json"), JSON.stringify({ claimed: "done", accept: [], verdict: "fail", mismatch: true, at: new Date().toISOString(), round: 1 }));
  assert.equal(ptk(["job", "wait", bad.id], env).status, 1);
  assert.equal(ptk(["job", "wait", done.id, bad.id], env).status, 1, "one pass is not enough");
  const running = record(s, { id: "job-w-run", pid: process.pid });
  const timed = ptk(["job", "wait", running.id, "--timeout", "2"], env);
  assert.equal(timed.status, 124, timed.stdout);
  assert.match(timed.stdout, /timeout after 2s[\s\S]*job-w-run/);
  assert.equal(ptk(["job", "wait", "job-nope"], env).status, 2, "an unknown job is an error, not a wait");
});

test("ptk job start refuses a bad task sheet and a taken resource, and starts otherwise", () => {
  const s = sandbox();
  const env = { PI_CODING_AGENT_DIR: s.agent, PTK_PI_BIN: FAKE_PI };
  const bad = ptk(["job", "start", "--brief", s.brief("Tidy things up."), "--cwd", s.work], env);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /no acceptance/);
  process.env.PTK_PI_BIN = FAKE_PI;
  try {
    const holder = record(s, { holds: ["bench:1"], pid: process.pid });
    takeHolds(s.data, holder);
    const clash = ptk(["job", "start", "--brief", s.brief("Write hello.txt.\nDone when: it says hi"), "--cwd", s.work, "--hold", "bench:1"], env);
    assert.equal(clash.status, 2);
    assert.match(clash.stderr, /already in use/);
    // --force-brief starts anyway and records why
    const forced = ptk(["job", "start", "--brief", s.brief("Tidy things up and handle edge cases."), "--cwd", s.work, "--accept", "node check.mjs", "--force-brief"], env);
    assert.equal(forced.status, 0, forced.stderr);
    const id = forced.stdout.match(/job job-\S+/)?.[0].slice(4) ?? "";
    assert.ok(id, forced.stdout);
    const job = readJob(jobDir(s.data, id));
    assert.equal(job?.forced, true);
    assert.match(job?.warnings?.join() ?? "", /leaves the worker guessing/);
    // wait for the detached watcher to finish the round, then check it ran through the fake pi
    const waited = ptk(["job", "wait", id, "--timeout", "60"], env);
    const why = () => {
      const d = jobDir(s.data, id);
      const read = (f: string) => (existsSync(join(d, f)) ? readFileSync(join(d, f), "utf8") : `(no ${f})`);
      return `the forced job still runs: ${waited.stdout}\n${waited.stderr}\n${read("job.json")}\n${read("watch.err.log")}\n${read("events.err.log")}\n${read("events.jsonl").slice(-1500)}`;
    };
    assert.equal(waited.status, 0, why());
    assert.equal(existsSync(join(s.work, "hello.txt")), true);
  } finally {
    delete process.env.PTK_PI_BIN;
  }
});

test("ptk job stop kills a running job and gives its resources back", () => {
  const s = sandbox();
  const env = { PI_CODING_AGENT_DIR: s.agent, PTK_PI_BIN: FAKE_PI };
  process.env.PTK_PI_BIN = FAKE_PI;
  try {
    const started = ptk(["job", "start", "--brief", s.brief("HANG here.\nDone when: never"), "--cwd", s.work, "--hold", "bench:7"], env);
    assert.equal(started.status, 0, started.stderr);
    const id = started.stdout.match(/job (job-\S+)/)?.[1] ?? "";
    assert.ok(id, started.stdout);
    // wait until the hold is on disk and the process is there
    for (let i = 0; i < 100 && !readJob(jobDir(s.data, id))?.pid; i++) spawnSync(process.execPath, ["-e", "setTimeout(()=>{},100)"]);
    assert.equal(readJob(jobDir(s.data, id))?.status, "running");
    const stopped = ptk(["job", "stop", "--hold", "bench:*"], env);
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.match(stopped.stdout, new RegExp(`stopped 1 job\\(s\\) holding bench:\\*: ${id}`));
    assert.equal(readJob(jobDir(s.data, id))?.status, "stopped");
    assert.deepEqual(liveLeases(s.data).filter((l) => l.kind === "resource"), [], "the bench is free again");
  } finally {
    delete process.env.PTK_PI_BIN;
  }
});

test("the record of a hold names the job owner, so a job lease and a lead lease can be told apart", () => {
  const s = sandbox();
  const job = record(s, { holds: ["repo:D:/dev/x"], pid: process.pid });
  takeHolds(s.data, job);
  const held = liveLeases(s.data).filter((l) => l.kind === "resource");
  assert.equal(held.length, 1);
  assert.equal(held[0].owner, jobOwner(job.id));
  assert.deepEqual(held[0].resources, ["repo:D:/dev/x"]);
  rmSync(jobDir(s.data, job.id), { recursive: true, force: true });
});

test("a running job's hold refuses a team run and a lead's claim on the same resource; a dead job's does not", () => {
  const s = sandbox();
  const job = record(s, { holds: ["bench:1"], pid: process.pid });
  takeHolds(s.data, job);
  // team_run and `leads claim` (extensions/index.ts) ask exactly this: is a wanted resource held by someone else?
  const takenByRun = resourceLeaseConflicts(liveLeases(s.data), "lead:someone-else", ["bench:1"]);
  assert.equal(takenByRun.length, 1, "the run would be refused before it starts");
  assert.equal(takenByRun[0].owner, jobOwner(job.id), "and it says who holds it");
  assert.equal(resourceLeaseConflicts(liveLeases(s.data), "lead:someone-else", ["bench:2"]).length, 0, "another bench is free");
  assert.deepEqual(resourceLeaseConflicts(liveLeases(s.data), jobOwner(job.id), ["bench:1"]), [], "the holder is not blocked by itself");
  writeJob(jobDir(s.data, job.id), { ...job, pid: 0 });
  assert.deepEqual(resourceLeaseConflicts(liveLeases(s.data), "lead:someone-else", ["bench:1"]), [], "the holder died: the bench is free");
});

test("the verdict of an earlier round does not answer the round that is on now", () => {
  const s = sandbox();
  const job = record(s, { pid: process.pid, round: 1 });
  const dir = jobDir(s.data, job.id);
  const round1 = { claimed: "done", accept: [], verdict: "pass" as const, mismatch: false, at: new Date().toISOString(), round: 1 };
  writeFileSync(join(dir, "result.json"), JSON.stringify(round1));
  // `job say` starts round 2: the old verdict is kept aside and stops counting.
  writeJob(dir, { ...job, round: 2, status: "running" });
  archiveResult(dir, 2);
  assert.equal(existsSync(join(dir, "result.1.json")), true, "the earlier verdict is kept");
  assert.equal(existsSync(join(dir, "result.json")), false, "and it is not the answer of the round that is on now");
  assert.equal(statusOf(readJob(dir)!, undefined), "running");
  assert.equal(currentResult(readJob(dir)!, readResult(dir)), undefined);
  // Archiving again (the file is already there) keeps the copy instead of losing the verdict.
  writeFileSync(join(dir, "result.json"), JSON.stringify(round1));
  archiveResult(dir, 2);
  assert.equal(existsSync(join(dir, "result.1.json")), true);
  assert.equal(JSON.parse(readFileSync(join(dir, "result.1.json"), "utf8")).round, 1);
});

test("a resource a running lead or team run holds refuses a ptk job too", () => {
  const s = sandbox();
  const board = join(s.data, "board");
  const now = new Date().toISOString();
  writeCard(board, { name: "api", owner: "h:1:aaa", cwd: "/c", status: "", working: true, files: [], startedAt: now, updatedAt: now });
  writeLease(leaseDir(board), newResourceLease({ owner: "h:1:aaa", lead: "api", resources: ["bench:158"], reason: "team run: login" }, 60));
  // The other way round than the test above: a job must see what a lead holds, not only what another job holds.
  assert.throws(() => takeHolds(s.data, record(s, { holds: ["bench:158"], pid: process.pid })), /already in use[\s\S]*api holds bench:158/, "a lead's bench refuses a job");
  assert.throws(() => takeHolds(s.data, record(s, { holds: ["bench:*"], pid: process.pid })), /already in use/, "and a whole group does too");
  takeHolds(s.data, record(s, { holds: ["bench:159"], pid: process.pid }));
  // The lead's card goes stale (the session ended): its lease is no longer in force.
  writeCard(board, { name: "api", owner: "h:1:aaa", cwd: "/c", status: "", working: false, files: [], startedAt: now, updatedAt: new Date(Date.now() - 3_600_000).toISOString() });
  takeHolds(s.data, record(s, { holds: ["bench:158"], pid: process.pid }));
});

test("stopping a job whose pi has already exited also stops the acceptance command it left running", () => {
  const s = sandbox();
  writeFileSync(join(s.work, "hang.mjs"), 'import { writeFileSync } from "node:fs";\nwriteFileSync("accept.pid", String(process.pid));\nsetInterval(() => {}, 1000);\n');
  const env = { PI_CODING_AGENT_DIR: s.agent, PTK_PI_BIN: FAKE_PI };
  const previous = process.env.PTK_PI_BIN;
  process.env.PTK_PI_BIN = FAKE_PI;
  let id = "";
  try {
    const started = ptk(["job", "start", "--brief", s.brief("Write hello.txt with hi.\nDone when: hello.txt says hi"), "--cwd", s.work, "--hold", "bench:11", "--accept", "node hang.mjs"], env);
    assert.equal(started.status, 0, started.stderr);
    id = started.stdout.match(/job (job-\S+)/)?.[1] ?? "";
    assert.ok(id, started.stdout);
    const pidFile = join(s.work, "accept.pid");
    for (let i = 0; i < 300 && !existsSync(pidFile); i++) spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 100)"]);
    assert.ok(existsSync(pidFile), "the acceptance command is running");
    const acceptPid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(pidAlive(acceptPid), true);
    const job = readJob(jobDir(s.data, id))!;
    assert.equal(pidAlive(job.pid), false, "pi has exited");
    assert.equal(statusOf(job, undefined), "running", "but the watcher is still running its check");
    assert.equal(ptk(["job", "stop", id], env).status, 0);
    for (let i = 0; i < 100 && pidAlive(acceptPid); i++) spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 100)"]);
    assert.equal(pidAlive(acceptPid), false, "the acceptance command was killed with the watcher");
    assert.equal(readJob(jobDir(s.data, id))?.status, "stopped", "and the job stays stopped, not done");
    assert.deepEqual(liveLeases(s.data).filter((l) => l.kind === "resource"), [], "the bench is free again");
  } finally {
    // Never leave an endless acceptance command behind when an assertion fails first.
    if (id) ptk(["job", "stop", id], env);
    if (previous === undefined) delete process.env.PTK_PI_BIN;
    else process.env.PTK_PI_BIN = previous;
  }
});

test("a round that cannot find pi gives its resources back instead of holding them until they expire", async () => {
  const s = sandbox();
  const job = record(s, { holds: ["bench:12"], pid: process.pid });
  takeHolds(s.data, job);
  // The lease file itself, not what liveLeases() shows: a job that ended makes its own lease invisible anyway.
  const leases = () => readdirSync(leaseDir(join(s.data, "board")));
  assert.equal(leases().length, 1);
  const saved = { PATH: process.env.PATH, PTK_PI_BIN: process.env.PTK_PI_BIN, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  try {
    // No fake pi, nothing on PATH and no managed install under this agent dir: resolvePi() finds nothing.
    delete process.env.PTK_PI_BIN;
    process.env.PATH = "";
    process.env.PI_CODING_AGENT_DIR = s.agent;
    const result = await runRound({ dataDir: s.data, job, prompt: "Write hello.txt.", round: 1 });
    assert.equal(result?.verdict, "fail");
    assert.match(result?.claimed ?? "", /pi was not found/);
    assert.deepEqual(leases(), [], "nothing keeps a bench when nothing ran");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("ptk job say takes the holds again for the new round and keeps pi's session", () => {
  const s = sandbox();
  const env = { PI_CODING_AGENT_DIR: s.agent, PTK_PI_BIN: FAKE_PI };
  const previous = process.env.PTK_PI_BIN;
  process.env.PTK_PI_BIN = FAKE_PI;
  try {
    const started = ptk(["job", "start", "--brief", s.brief("Write hello.txt with hi.\nDone when: hello.txt says hi"), "--cwd", s.work, "--hold", "bench:9", "--accept", "node check.mjs"], env);
    assert.equal(started.status, 0, started.stderr);
    const id = started.stdout.match(/job (job-\S+)/)?.[1] ?? "";
    assert.ok(id, started.stdout);
    assert.equal(ptk(["job", "wait", id, "--timeout", "90"], env).status, 0, "the first round passes and gives the bench back");
    assert.deepEqual(liveLeases(s.data).filter((l) => l.kind === "resource"), []);
    // Round 2 hangs on purpose (the fake pi reads HANG from its prompt): the follow-up must hold the bench again
    // while it runs, or another job or team run could take it in the middle of the follow-up.
    const said = ptk(["job", "say", id, "HANG and keep going."], env);
    assert.equal(said.status, 0, said.stderr);
    let lease = liveLeases(s.data).filter((l) => l.kind === "resource");
    for (let i = 0; i < 50 && !lease.length; i++) {
      spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 100)"]);
      lease = liveLeases(s.data).filter((l) => l.kind === "resource");
    }
    assert.equal(lease.length, 1, "the follow-up round holds the bench again");
    assert.equal(lease[0].owner, jobOwner(id));
    assert.deepEqual(lease[0].resources, ["bench:9"]);
    assert.equal(readJob(jobDir(s.data, id))?.round, 2, "round 2");
    assert.equal(readJob(jobDir(s.data, id))?.sessionId, id, "the same pi session");
    ptk(["job", "stop", id], env);
    assert.deepEqual(liveLeases(s.data).filter((l) => l.kind === "resource"), [], "stopping gives it back");
  } finally {
    if (previous === undefined) delete process.env.PTK_PI_BIN;
    else process.env.PTK_PI_BIN = previous;
  }
});
