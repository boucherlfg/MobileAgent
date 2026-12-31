import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };

const server = createServer(async (req, res) => {
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/\/$/, "/index.html");
  try {
    const body = await readFile(join(root, path));
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(0);
const url = `http://localhost:${server.address().port}/`;

const sse = (events) => ({
  status: 200,
  headers: { "content-type": "text/event-stream", "access-control-allow-origin": "*" },
  body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
});
const json = (body, status = 200) => ({
  status, contentType: "application/json",
  headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body),
});

// Anthropic-shaped replies
const aText = (text) => sse([
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" } },
]);
const aTool = (name, input) => sse([
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" } },
]);

// The relay: only the app's origin and the listed paths get through
const { default: relay } = await import("../proxy/worker.mjs");
const origin = "https://boucherlfg.github.io";
const realFetch = globalThis.fetch;
const forwarded = [];
globalThis.fetch = async (target, init) => {
  forwarded.push({ target, init });
  return new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } });
};
const call = (path, init = {}) => relay.fetch(new Request(`https://relay.test${path}`, {
  ...init, headers: { origin, authorization: "Bearer k", cookie: "no", ...init.headers },
}));
assert.equal((await call("/v1/models", { headers: { origin: "https://evil.example" } })).status, 403);
assert.equal((await call("/api/delete", { method: "POST" })).status, 404);
assert.equal((await call("/v1/chat/completions", { method: "OPTIONS" })).headers.get("access-control-allow-origin"), origin);
assert.equal(forwarded.length, 0);
const relayed = await call("/v1/chat/completions", { method: "POST", body: "{}" });
assert.equal(relayed.headers.get("access-control-allow-origin"), origin);
assert.equal(relayed.headers.get("content-type"), "text/event-stream");
assert.equal(forwarded[0].target, "https://ollama.com/v1/chat/completions");
assert.equal(forwarded[0].init.headers.get("authorization"), "Bearer k");
assert.equal(forwarded[0].init.headers.get("cookie"), null);
globalThis.fetch = realFetch;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

const queue = [];
let contextSize = 0; // unknown unless a test sets it
const sent = [];
await page.route(/^(https:|http:\/\/localhost:11434)/, async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") {
    return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" } });
  }
  // Context window lookups are answered apart from the scripted replies.
  if (/\/api\/(show|ps)$|\/v1\/models\/claude/.test(req.url()) ||
      (req.url().endsWith("openrouter.ai/api/v1/models") && !queue[0]?.modelList)) {
    return route.fulfill(json({
      models: [{ name: "local-model:8b", context_length: contextSize }],
      model_info: { "x.context_length": contextSize },
      max_input_tokens: contextSize, data: [{ id: "vendor/model-a", context_length: contextSize }],
    }));
  }
  sent.push({ url: req.url(), method: req.method(), headers: req.headers(), body: req.postDataJSON() });
  const next = queue.shift();
  assert.ok(next, `unexpected request: ${req.url()}`);
  await route.fulfill(next);
});

const idle = () => page.locator("#stop").waitFor({ state: "hidden" });
const say = async (text) => { await page.fill("#input", text); await page.click("#send"); };
// A new chat asks for agent.md, then AGENTS.md, then the .agent/skills folder.
const none = () => [json({ message: "Not Found" }, 404), json({ message: "Not Found" }, 404), json({ message: "Not Found" }, 404)];
const saveSettings = () => page.click("#settings-form button[type=submit]");

await page.goto(url);
await say("hi");
assert.match(await page.textContent("#settings-error"), /Ollama API key/, "Ollama Cloud is the default");
assert.equal(await page.inputValue("#base-url"), "https://mobileagent-relay.boucherlfg.workers.dev");
assert.equal(await page.inputValue("#provider"), "ollama-cloud");

// Ollama Cloud: the page talks to the relay, which talks to ollama.com
await page.fill("#base-url", "https://relay.example.workers.dev");
await page.fill("#api-key", "ollama-key");
await page.fill("#model", "cloud-model");
await page.check("#web");
await saveSettings();
queue.push(
  sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "w0", function: { name: "web_search", arguments: '{"query":"q"}' } }] }, finish_reason: "tool_calls" }] }]),
  json({ results: [] }),
  sse([{ choices: [{ delta: { content: "From the cloud." }, finish_reason: "stop" }] }]),
);
await say("hi");
await page.getByText("From the cloud.").waitFor();
await idle();
assert.equal(sent[0].url, "https://relay.example.workers.dev/v1/chat/completions");
assert.equal(sent[1].url, "https://relay.example.workers.dev/api/web_search");
assert.equal(sent[1].headers.authorization, "Bearer ollama-key");
sent.length = 0;
await page.click("#open-settings");
await page.uncheck("#web");
await page.selectOption("#provider", "ollama");
await saveSettings();
await page.click("#open-settings");
assert.equal(await page.inputValue("#base-url"), "http://localhost:11434/v1");
assert.ok(await page.locator("#key-row").isHidden());
await page.fill("#base-url", "http://192.168.1.5:11434");
await saveSettings();
assert.match(await page.textContent("#settings-error"), /https/);
await page.fill("#base-url", "http://localhost:11434");
queue.push(json({ data: [{ id: "local-model:8b" }] }));
await page.click("#load-models");
await page.getByText("1 models").waitFor();
await page.fill("#model", "local-model:8b");
await saveSettings();
queue.push(sse([{ choices: [{ delta: { content: "Hello from here." }, finish_reason: "stop" }] }]));
await say("hi");
await page.getByText("Hello from here.").waitFor();
await idle();
assert.equal(sent[0].url, "http://localhost:11434/v1/models");
assert.equal(sent[1].url, "http://localhost:11434/v1/chat/completions");
assert.equal(sent[1].headers.authorization, undefined);
sent.length = 0;
await page.click("#open-settings");
await page.selectOption("#provider", "anthropic");

await page.fill("#api-key", "sk-ant-test");
await page.fill("#github-token", "ghp_test");
await saveSettings();
await page.fill("#repo", "me/project");

// Edits are staged, then committed together in one approved commit
const content = Buffer.from("héllo world\n").toString("base64");
const blob = (sha, text) => json({ type: "file", encoding: "base64", sha, content: Buffer.from(text).toString("base64") });
queue.push(
  ...none(),
  aTool("edit_files", { edits: [
    { path: "a.txt", old_text: "world", new_text: "there" },
    { path: "b.sh", old_text: "one", new_text: "two" },
    { path: "a.txt", old_text: "héllo", new_text: "salut" },
  ] }),
  blob("sha-a", "héllo world\n"),
  blob("sha-b", "one\n"),
  aTool("commit_changes", { message: "Update greeting" }),
  json({ default_branch: "main" }),
  json({ object: { sha: "head1" } }),
  json({ tree: { sha: "tree1" } }),
  json({ tree: [
    { path: "a.txt", type: "blob", mode: "100644", sha: "sha-a" },
    { path: "b.sh", type: "blob", mode: "100755", sha: "sha-b" },
  ] }),
  json({ sha: "tree2" }),
  json({ sha: "1234567890" }),
  json({}),
  aText("Done. <img src=x onerror=alert(1)>"),
);
await say("change the greeting");
await page.click("#confirm-yes");
await page.getByText("Done. <img").waitFor();
await idle();
assert.match(sent[0].url, /contents\/agent\.md$/);
assert.match(sent[1].url, /contents\/AGENTS\.md$/);
assert.match(sent[2].url, /contents\/\.agent\/skills/);
sent.splice(0, 3);
assert.equal(sent[0].headers["x-api-key"], "sk-ant-test");
assert.equal(sent[0].headers["anthropic-dangerous-direct-browser-access"], "true");
assert.equal(sent[0].body.model, "claude-opus-5-6");
assert.equal(sent[0].body.fallbacks, "default");
assert.equal(sent[1].headers.authorization, "Bearer ghp_test");
assert.equal(sent.filter((r) => r.url.includes("api.github.com") && r.method !== "GET").length, 3, "one commit");
const tree = sent.find((r) => r.method === "POST" && r.url.endsWith("/git/trees")).body;
assert.equal(tree.base_tree, "tree1");
assert.deepEqual(tree.tree.map((e) => [e.path, e.mode, e.content]),
  [["a.txt", "100644", "salut there\n"], ["b.sh", "100755", "two\n"]]);
assert.deepEqual(sent.find((r) => r.method === "PATCH").body, { sha: "1234567890" });
assert.equal(sent[3].body.messages[1].content[0].signature, "SIG");
assert.match(sent.at(-1).body.messages.at(-1).content[0].content, /Committed 2 files as 1234567/);
assert.equal(await page.locator("#log img").count(), 0, "model output must stay text");
assert.equal(await page.locator("#log details.group").count(), 1, "consecutive calls fold together");
assert.match(await page.locator("#log details.group > summary").textContent(), /2 tool calls · commit_changes/);
assert.ok(await page.locator("#staged").isHidden());

// The repository belongs to the chat: fixed once started, asked again in a new one
assert.ok(await page.locator("#chat-repo").isHidden());
assert.match(await page.textContent("#status-line"), /me\/project/);

// Staged changes wait; a rejected commit writes nothing, and they can be discarded
let before = sent.length;
queue.push(
  aTool("write_file", { path: "c.txt", content: "x" }), json({ message: "Not Found" }, 404),
  aTool("commit_changes", { message: "Add c" }), json({ default_branch: "main" }),
  aText("Not written."),
);
await say("add c");
await page.click("#confirm-no");
await page.getByText("Not written.").waitFor();
await idle();
assert.equal(sent.slice(before).filter((r) => r.url.includes("api.github.com") && r.method !== "GET").length, 0);
assert.match(await page.textContent("#staged-text"), /1 file changed, not committed/);
page.once("dialog", (d) => d.accept());
await page.click("#discard");
assert.ok(await page.locator("#staged").isHidden());

before = sent.length;
queue.push(aTool("read_file", { path: "../../../user" }), aText("Refused path."));
await say("read it");
await page.getByText("Refused path.").waitFor();
await idle();
assert.equal(sent.length - before, 2, "no GitHub request for a traversal path");

// An API error restores the typed message and keeps history clean
queue.push(json({ error: { message: "bad key" } }, 401));
await say("again");
await page.getByText("bad key").waitFor();
assert.equal(await page.inputValue("#input"), "again");

// Switching provider is saved across reloads and starts a new chat
await page.click("#open-settings");
await page.selectOption("#provider", "openrouter");
await page.fill("#api-key", "sk-or-test");
queue.push({ ...json({ data: [{ id: "vendor/model-b" }, { id: "vendor/model-a" }] }), modelList: true });
await page.click("#load-models");
await page.getByText("2 models").waitFor();
await page.fill("#model", "vendor/model-a");
await saveSettings();
await page.reload();
assert.match(await page.textContent("#status-line"), /OpenRouter · vendor\/model-a/);
await page.click("#open-settings");
assert.equal(await page.inputValue("#provider"), "openrouter");
await page.selectOption("#provider", "anthropic");
assert.equal(await page.inputValue("#api-key"), "sk-ant-test", "keys are kept per provider");
await page.click("#cancel-settings");

// OpenAI-compatible tool loop, with arguments split across chunks
before = sent.length + 3;
queue.push(
  ...none(),
  sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", extra_content: { sig: 1 }, function: { name: "read_file", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: "tool_calls" }] },
  ]),
  json({ type: "file", encoding: "base64", sha: "abc", content }),
  sse([{ choices: [{ delta: { content: "It greets." }, finish_reason: "stop" }] }]),
);
await say("what is in a.txt?");
await page.getByText("It greets.").waitFor();
await idle();
assert.equal(sent[before].url, "https://openrouter.ai/api/v1/chat/completions");
assert.equal(sent[before].headers.authorization, "Bearer sk-or-test");
const followUp = sent[before + 2].body.messages;
assert.deepEqual(followUp.map((m) => m.role), ["system", "user", "assistant", "tool"]);
assert.deepEqual(followUp[2].tool_calls[0].extra_content, { sig: 1 });
assert.equal(followUp[3].content, "héllo world\n");

await page.reload();
await page.getByText("It greets.").waitFor();

// Skills: saved with approval, listed in a later chat, loaded on request, deletable
const oTool = (name, args) => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: `s-${name}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] }]);
const oText = (text) => sse([{ choices: [{ delta: { content: text }, finish_reason: "stop" }] }]);
await page.click("#new-chat");
queue.push(oTool("save_skill", { name: "haiku", description: "Write haiku", instructions: "Use 5-7-5." }), oText("Saved it."));
await say("save a haiku skill");
await page.click("#confirm-yes");
await page.getByText("Saved it.").waitFor();
await idle();

await page.click("#new-chat");
await page.fill("#repo", "me/project");
before = sent.length;
const fileJson = (text) => json({ type: "file", encoding: "base64", sha: "s", content: Buffer.from(text).toString("base64") });
queue.push(
  fileJson("Always answer in French."),
  json({ message: "Not Found" }, 404),
  oTool("use_skill", { name: "haiku" }),
  oText("Voici."),
);
await say("write a haiku");
await page.getByText("Voici.").waitFor();
await idle();
assert.equal(sent[before].url, "https://api.github.com/repos/me/project/contents/agent.md");
assert.equal(sent[before + 1].url, "https://api.github.com/repos/me/project/contents/.agent/skills");
const prompt = sent[before + 2].body.messages[0].content;
assert.match(prompt, /- haiku: Write haiku/);
assert.match(prompt, /Always answer in French/);
assert.equal(sent[before + 3].body.messages.at(-1).content, "Use 5-7-5.");
await page.getByText("Loaded agent.md").waitFor();

await page.click("#open-settings");
page.once("dialog", (d) => d.accept());
await page.click("#skills summary");
await page.click("#skills button");
assert.equal(await page.locator("#skills details").count(), 0);
await page.click("#cancel-settings");

// Skills in .agent/skills: listed from their files, read only when loaded
const skillFile = (text) => json({ type: "file", encoding: "base64", sha: "s", content: Buffer.from(text).toString("base64") });
const deploy = "---\ndescription: Ship it safely\n---\n# Deploy\n\nRun the checks first.\n";
await page.click("#new-chat");
await page.fill("#repo", "me/project");
before = sent.length;
queue.push(
  json({ message: "Not Found" }, 404),
  json({ message: "Not Found" }, 404),
  json([
    { type: "file", name: "haiku.md", path: ".agent/skills/haiku.md" },
    { type: "file", name: "deploy.md", path: ".agent/skills/deploy.md" },
    { type: "dir", name: "old", path: ".agent/skills/old" },
  ]),
  skillFile("Write a haiku about it.\n"),
  skillFile(deploy),
  oTool("use_skill", { name: "deploy" }),
  skillFile(deploy),
  oText("Shipped."),
);
await say("how do I deploy?");
await page.getByText("Shipped.").waitFor();
await idle();
assert.match(sent[before + 2].url, /repos\/me\/project\/contents\/\.agent\/skills$/);
assert.match(sent[before + 3].url, /contents\/\.agent\/skills\/haiku\.md/);
assert.equal(sent[before + 4].url, "https://api.github.com/repos/me/project/contents/.agent/skills/deploy.md");
const repoPrompt = sent[before + 5].body.messages[0].content;
assert.match(repoPrompt, /- haiku: Write a haiku about it\./);
assert.match(repoPrompt, /- deploy: Ship it safely/);
assert.equal(sent[before + 7].body.messages.at(-1).content, "# Deploy\n\nRun the checks first.");
await page.getByText("Loaded 2 skills from .agent/skills").waitFor();

// Over the limit is reported, a browser skill hides a repository one, and Stop just stops
await page.evaluate(() => localStorage.setItem("mobileagent.skills",
  JSON.stringify([{ name: "s0", description: "Mine", instructions: "Browser version." }])));
await page.click("#new-chat");
await page.fill("#repo", "me/project");
before = sent.length;
queue.push(
  json({ message: "Not Found" }, 404),
  json({ message: "Not Found" }, 404),
  json(Array.from({ length: 21 }, (_, i) => ({ type: "file", name: `s${i}.md`, path: `.agent/skills/s${i}.md` }))),
  ...Array.from({ length: 20 }, () => skillFile("Theirs.\n")),
  oText("Listed."),
);
await say("list skills");
await page.getByText("Listed.").waitFor();
await idle();
await page.getByText("Skipped 1 more skill file").waitFor();
const listed = sent.at(-1).body.messages[0].content;
assert.match(listed, /- s0: Mine/);
assert.doesNotMatch(listed, /- s0: Theirs/);
assert.match(listed, /- s1: Theirs/);
await page.evaluate(() => localStorage.removeItem("mobileagent.skills"));

await page.click("#new-chat");
await page.fill("#repo", "me/project");
let release;
const held = new Promise((resolve) => { release = resolve; });
await page.route("**/contents/.agent/skills", async (route) => {
  await held;
  await route.abort().catch(() => {});
});
queue.push(json({ message: "Not Found" }, 404), json({ message: "Not Found" }, 404));
const asked = page.waitForRequest("**/contents/.agent/skills");
await say("stop me");
await asked;
await page.click("#stop");
await idle();
release();
await page.unroute("**/contents/.agent/skills");
await page.getByText("Stopped.").waitFor();
assert.equal(await page.getByText("Could not load the skills").count(), 0);
assert.equal(await page.inputValue("#input"), "stop me");

await page.click("#new-chat");
assert.equal(await page.inputValue("#repo"), "");
await page.fill("#repo", "me/other");
await page.fill("#branch", "dev");
await page.reload();
assert.equal(await page.inputValue("#repo"), "me/other");
before = sent.length + 3;
queue.push(
  ...none(),
  sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "o1", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }, finish_reason: "tool_calls" }] }]),
  json({ type: "file", encoding: "base64", sha: "abc", content }),
  sse([{ choices: [{ delta: { content: "Other repo read." }, finish_reason: "stop" }] }]),
);
await say("read a.txt");
await page.getByText("Other repo read.").waitFor();
await idle();
assert.equal(sent[before + 1].url, "https://api.github.com/repos/me/other/contents/a.txt?ref=dev");
assert.equal(sent[before + 1].headers.authorization, "Bearer ghp_test");

// Without a cloud key, web tools go to your own Ollama server
await page.click("#open-settings");
await page.selectOption("#provider", "ollama-cloud");
await page.fill("#api-key", "");
await page.selectOption("#provider", "openrouter");
await page.check("#web");
await saveSettings();
before = sent.length + 3;
queue.push(
  ...none(),
  sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "w1", function: { name: "web_search", arguments: '{"query":"news"}' } }] }, finish_reason: "tool_calls" }] }]),
  json({ results: [{ title: "Headline", url: "https://example.com/a", content: "Body" }] }),
  sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "w2", function: { name: "web_fetch", arguments: '{"url":"https://example.com/a"}' } }] }, finish_reason: "tool_calls" }] }]),
  json({ error: "unauthorized" }, 401),
  sse([{ choices: [{ delta: { content: "Searched." }, finish_reason: "stop" }] }]),
);
await say("search the news");
await page.getByText("Searched.").waitFor();
await idle();
assert.equal(sent[before + 1].url, "http://localhost:11434/api/experimental/web_search");
assert.equal(sent[before + 1].headers.authorization, undefined, "no provider or GitHub key goes to Ollama");
assert.equal(sent[before + 3].url, "http://localhost:11434/api/experimental/web_fetch");
assert.match(sent[before + 2].body.messages.at(-1).content, /Headline\nhttps:\/\/example.com\/a/);
assert.match(sent[before + 4].body.messages.at(-1).content, /ollama signin/);
assert.ok((await page.locator("#log summary").allTextContents()).includes("web_search news"));

// A message sent while the agent works reaches it at the next step
await page.click("#new-chat");
await page.fill("#repo", "");
let finish;
const slow = new Promise((resolve) => { finish = resolve; });
await page.route("**/chat/completions", async (route) => {
  await slow;
  await route.fallback();
}, { times: 1 });
before = sent.length;
queue.push(oText("Doing it the first way."), oText("Switched."));
await say("do it");
await say("no, the other way");
assert.match(await page.textContent("#working"), /1 message waiting/);
finish();
await page.getByText("Switched.").waitFor();
await idle();
assert.equal(sent[before + 1].body.messages.at(-1).content, "no, the other way");

// Step limit and auto-approve
await page.click("#open-settings");
await page.fill("#max-steps", "1");
await page.check("#auto-approve");
await saveSettings();
queue.push(oTool("save_skill", { name: "auto", description: "d", instructions: "i" }));
await say("save a skill");
await page.getByText("Stopped after 1 steps.").waitFor();
await idle();
assert.equal(await page.locator("#confirm").isVisible(), false);
assert.equal(await page.getByText("Approved automatically: Save the skill").count(), 1);
await page.click("#open-settings");
await page.fill("#max-steps", "25");
await page.uncheck("#auto-approve");
await saveSettings();
await page.evaluate(() => localStorage.removeItem("mobileagent.skills"));

// Background calls: the model carries on, then gets the result when it arrives
await page.click("#open-settings");
await page.check("#background");
await saveSettings();
await page.click("#new-chat");
await page.fill("#repo", "me/project");
let deliver;
const fileHeld = new Promise((resolve) => { deliver = resolve; });
await page.route("**/contents/slow.txt", async (route) => {
  if (route.request().method() === "OPTIONS") return route.fallback();
  await fileHeld;
  await route.fulfill(json({ type: "file", encoding: "base64", sha: "s", content: Buffer.from("slow data").toString("base64") }));
});
before = sent.length;
queue.push(...none(), oTool("read_file", { path: "slow.txt" }), oText("Waiting on it."), oText("Got slow data."));
await say("read the slow file");
await page.getByText("Waiting on it.").waitFor(); // the model was not blocked
assert.match(sent.at(-1).body.messages.at(-1).content, /Running in the background/);
deliver();
await page.getByText("Got slow data.").waitFor();
await idle();
assert.match(sent.at(-1).body.messages.at(-1).content, /not from the user[\s\S]*slow data/);
await page.unroute("**/contents/slow.txt");
await page.click("#open-settings");
await page.uncheck("#background");
await saveSettings();

// Context meter and automatic compaction
const oUsage = (text, tokens) => sse([
  { choices: [{ delta: { content: text }, finish_reason: "stop" }] },
  { choices: [], usage: { prompt_tokens: tokens - 10, completion_tokens: 10 } },
]);
contextSize = 1000;
await page.click("#new-chat");
await page.fill("#repo", "");
queue.push(oUsage("First answer.", 800));
await say("first question");
await page.getByText("First answer.").waitFor();
await idle();
assert.match(await page.textContent("#context-text"), /20% context left \(800 of 1k\)/);
before = sent.length;
queue.push(oUsage("SUMMARY TEXT", 900), oUsage("Second answer.", 100));
await say("second question");
await page.getByText("Second answer.").waitFor();
await idle();
assert.match(sent[before].body.messages.at(-1).content, /about to be compacted/);
const compacted = sent[before + 1].body.messages;
assert.deepEqual(compacted.map((m) => m.role), ["system", "user", "user"]);
assert.match(compacted[1].content, /SUMMARY TEXT/);
assert.equal(compacted[2].content, "second question");
assert.match(await page.textContent("#context-text"), /90% context left/);
queue.push(oUsage("MANUAL SUMMARY", 100));
await page.click("#compact");
await page.getByText("Compacted the conversation.", { exact: true }).waitFor();

// Earlier chats can be reopened, renamed and deleted
await page.click("#open-chats");
const rows = page.locator("#chat-list li");
const count = await rows.count();
assert.ok(count >= 4);
const first = rows.filter({ hasText: "change the greeting" });
page.once("dialog", (d) => d.accept("Greeting fix"));
await first.getByText("Rename").click();
await page.getByText("Greeting fix").click();
assert.match(await page.textContent("#status-line"), /Anthropic .*claude-opus-5-6 · me\/project/);
await page.getByText("Done. <img").waitFor();
await page.reload();
await page.getByText("Done. <img").waitFor();
await page.click("#open-chats");
page.once("dialog", (d) => d.accept());
await rows.filter({ hasText: "Greeting fix" }).getByText("Delete").click();
assert.equal(await rows.count(), count - 1);
await page.click("#close-chats");
assert.equal(await page.locator("#log .msg.user").count(), 0, "deleting the open chat starts a new one");

// Phone layout: nothing scrolls sideways and controls are big enough to tap
await page.setViewportSize({ width: 320, height: 640 });
const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const small = () => page.$$eval("button, input, select, textarea", (nodes) =>
  nodes.filter((n) => n.checkVisibility() && (n.closest("label.check") ?? n).getBoundingClientRect().height < 44).map((n) => n.id));
await page.click("#new-chat");
assert.ok(await fits());
assert.deepEqual(await small(), []);
await page.click("#open-settings");
assert.ok(await fits());
assert.deepEqual(await small(), []);
assert.equal((await page.locator("#settings").boundingBox()).width, 320);
await page.click("#cancel-settings");
await page.click("#open-chats");
assert.ok(await fits());
assert.deepEqual(await small(), []);
await page.click("#close-chats");
await page.setViewportSize({ width: 390, height: 780 });

assert.deepEqual(errors, []);
assert.equal(queue.length, 0);
if (process.env.SHOTS) {
  await page.click("#open-chats");
  await page.screenshot({ path: join(process.env.SHOTS, "chats.png") });
  await page.click("#close-chats");
  await page.fill("#repo", "boucherlfg/MobileAgent");
  await page.screenshot({ path: join(process.env.SHOTS, "chat.png") });
  await page.click("#open-settings");
  await page.screenshot({ path: join(process.env.SHOTS, "settings.png") });
}
await browser.close();
server.close();
console.log("All checks passed.");
