// Turns a recorded Claude Code session into the transcript the player replays.
//
//   node scripts/demo/video/build-transcript.mjs --turns <dir> --plan <plan.json> --out <transcript.json>
//
// <dir> holds one `turn-<n>.jsonl` per prompt, as written by
// `claude -p "<prompt>" --output-format stream-json --verbose`. The plan names the scenes and
// carries the prompts and the cards' text; everything the agent did and said comes from the
// recording:
//   - every `saldo` invocation the agent ran, in order. Shell filters after a pipe are dropped,
//     and a compound command becomes one line per invocation;
//   - the Skill and Write calls, as one line each;
//   - the agent's final answer of each turn, word for word.
// A tool call that failed or was refused is left out.
import fs from "node:fs/promises";
import path from "node:path";

function option(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const turnsDir = option("turns");
const planPath = option("plan");
const out = option("out");
if (!turnsDir || !planPath || !out) {
  console.error("usage: build-transcript.mjs --turns <dir> --plan <plan.json> --out <transcript.json>");
  process.exit(2);
}
const plan = JSON.parse(await fs.readFile(planPath, "utf8"));

// The `saldo` invocations in one shell command, without redirections or what follows a pipe.
function invocations(shell) {
  return shell.split(/&&|;|\n/).map((part) => part.split(" | ")[0].trim())
    .filter((part) => /^saldo(\s|$)/.test(part) && !/^saldo --version$/.test(part))
    .map((part) => part.replace(/\s+2>\S+/g, "").replace(/\s+/g, " "));
}

async function readTurn(number) {
  const events = (await fs.readFile(path.join(turnsDir, `turn-${number}.jsonl`), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const failed = new Set();
  let model, answer = "";
  for (const event of events) {
    if (event.type === "system" && event.subtype === "init") model = event.model;
    if (event.type === "user" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) if (block.type === "tool_result" && block.is_error) failed.add(block.tool_use_id);
    }
  }
  const commands = [];
  for (const event of events) {
    if (event.type !== "assistant") continue;
    for (const block of event.message.content) {
      if (block.type === "text" && block.text.trim()) answer = block.text.trim();   // the last text is the answer
      if (block.type !== "tool_use" || failed.has(block.id)) continue;
      if (block.name === "Skill") commands.push({ cmd: `skill ${block.input.skill}`, run: 0.35 });
      else if (block.name === "Write") commands.push({ cmd: `write ${path.basename(block.input.file_path)}`, run: 0.4 });
      else if (block.name === "Bash") for (const cmd of invocations(block.input.command)) commands.push({ cmd });
    }
  }
  return { model, commands, answer };
}

let model;
const scenes = [];
for (const scene of plan.scenes) {
  const turns = [];
  for (const turn of scene.turns) {
    const recorded = await readTurn(turn.turn);
    model ??= recorded.model;
    turns.push({ prompt: turn.prompt, commands: recorded.commands, answer: recorded.answer, ...(turn.hold ? { hold: turn.hold } : {}) });
  }
  scenes.push({ label: scene.label, turns });
}

const transcript = { meta: { ...plan.meta, model }, title: plan.title, footer: plan.footer, outro: plan.outro, scenes };
await fs.writeFile(out, `${JSON.stringify(transcript, null, 2)}\n`);
console.log(`${out}: ${scenes.length} scenes, ${scenes.reduce((sum, scene) => sum + scene.turns.length, 0)} turns, ${scenes.reduce((sum, scene) => sum + scene.turns.reduce((count, turn) => count + turn.commands.length, 0), 0)} commands`);
