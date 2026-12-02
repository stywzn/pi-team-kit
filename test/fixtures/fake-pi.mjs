// A fake pi for test/jobs.test.ts: it speaks pi's `--mode json` event stream, records the arguments and the prompt
// it was given (appended as one JSON line to the file in PTK_FAKE_PI_LOG), and decides what to do from the prompt:
//   HANG - make a tool call, print it, then never exit (a job that is still running)
//   FAIL - claim the work is done and exit 0 without doing it (the acceptance command then fails)
//   DONE - do the work (write hello.txt) and say so (the normal case)
import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const prompt = await new Promise((resolve) => {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (text += d));
  process.stdin.on("end", () => resolve(text));
  process.stdin.on("error", () => resolve(text));
});
const log = process.env.PTK_FAKE_PI_LOG;
if (log) appendFileSync(log, `${JSON.stringify({ args, prompt, cwd: process.cwd() })}\n`);

const mode = /HANG/.test(prompt) || /HANG/.test(args.join(" ")) ? "HANG" : /FAIL/.test(prompt) || /FAIL/.test(args.join(" ")) ? "FAIL" : "DONE";
const now = Date.now();
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const message = (content, stopReason = "stop") => ({ role: "assistant", content, timestamp: Date.now(), stopReason });

say({ type: "session", version: 3, id: value("--session-id"), timestamp: new Date(now).toISOString(), cwd: process.cwd() });
say({ type: "agent_start" });
say({ type: "message_start", message: message([], "pending") });
const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi > hello.txt" } };
say({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "bash", arguments: call.arguments, id: call.id } } });
say({ type: "message_end", message: message([call], "toolUse") });
if (mode === "HANG") {
  say({ type: "message_start", message: message([], "pending") });
  say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "still working" } });
  setInterval(() => say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "." } }), 60_000);
} else {
  if (mode === "DONE") writeFileSync("hello.txt", "hi\n");
  const claimed = mode === "DONE" ? "Done: wrote hello.txt with hi." : "Done: hello.txt is written, all checks pass.";
  say({ type: "message_start", message: message([], "pending") });
  say({ type: "message_end", message: message([{ type: "text", text: claimed }]) });
  say({ type: "turn_end", message: message([{ type: "text", text: claimed }]), toolResults: [] });
  say({ type: "agent_settled", aborted: false });
  process.exit(0);
}
