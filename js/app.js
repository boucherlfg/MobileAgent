import { PROVIDERS, listModels } from "./providers.js";
import { loadSettings, saveSettings, activeConfig, configProblem, webAccess } from "./settings.js";
import { runAgent, systemPrompt, repair } from "./agent.js";
import { compact } from "./context.js";
import { githubTools, webTools, repoProblem, loadInstructions } from "./tools.js";
import { loadSkills, deleteSkill, skillTools } from "./skills.js";

const CHAT_KEY = "mobileagent.chat";
const $ = (id) => document.getElementById(id);

let settings = loadSettings();
let chat = loadChat();
let running = null; // AbortController while the agent works

function loadChat() {
  try {
    return JSON.parse(localStorage.getItem(CHAT_KEY));
  } catch {
    return null;
  }
}

function saveChat() {
  try {
    localStorage.setItem(CHAT_KEY, JSON.stringify(chat));
  } catch {
    note("This chat is too large to save. It will be lost if you close the page.", "error");
  }
}

// A conversation belongs to one provider and model: history formats
// differ between providers, and models can't reuse each other's reasoning.
function chatIdentity() {
  const config = activeConfig(settings);
  return JSON.stringify([config.id, config.baseUrl, config.model, config.context, Boolean(settings.githubToken), settings.web && webAccess(settings)?.base]);
}

/** repo and branch are chosen per chat and fixed once its first message is sent. */
function newChat({ repo = "", branch = "" } = {}) {
  chat = { identity: chatIdentity(), repo, branch, system: "", history: [], log: [] };
  saveChat();
  renderLog();
}

const chatGithub = () => ({ repo: chat.repo, branch: chat.branch, token: settings.githubToken });

// ---- Transcript ----

// Everything is inserted as text, never as HTML: model and file output is untrusted.
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function append(node) {
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(node);
  if (atBottom) log.scrollTop = log.scrollHeight;
  return node;
}

function toolView(entry) {
  const details = element("details", "tool");
  const subject = entry.input?.path ?? entry.input?.query ?? entry.input?.url ?? entry.input?.name;
  const target = subject ? ` ${subject}` : "";
  details.append(element("summary", "", `${entry.name}${target}`), element("pre", "", entry.output ?? "Running…"));
  if (entry.isError) details.classList.add("failed");
  return details;
}

function note(text, kind = "note") {
  append(element("div", `msg ${kind}`, text));
}

function record(entry) {
  chat.log.push(entry);
}

let streaming = null; // { node, entry } for the reply being written

const ui = {
  text(delta) {
    if (!streaming) {
      const entry = { type: "assistant", text: "" };
      record(entry);
      streaming = { entry, node: append(element("div", "msg assistant")) };
    }
    streaming.entry.text += delta;
    const log = $("log");
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    streaming.node.textContent = streaming.entry.text;
    if (atBottom) log.scrollTop = log.scrollHeight;
  },
  endText() {
    streaming = null;
  },
  note(text) {
    record({ type: "note", text });
    note(text);
  },
  usage: renderUsage,
  tool(call) {
    const { path, query, url, name } = call.input ?? {};
    const entry = { type: "tool", name: call.name, input: { path, query, url, name } };
    record(entry);
    const node = append(toolView(entry));
    return {
      done(output, isError) {
        entry.output = output.slice(0, 2000);
        entry.isError = isError;
        node.querySelector("pre").textContent = entry.output;
        node.classList.toggle("failed", isError);
      },
    };
  },
};

function renderLog() {
  $("log").replaceChildren();
  if (!chat.log.length) {
    const problem = configProblem(activeConfig(settings));
    note(problem ? `Open Settings to get started. ${problem}` : "Ready.");
  }
  for (const entry of chat.log) {
    if (entry.type === "tool") append(toolView(entry));
    else append(element("div", `msg ${entry.type}`, entry.text));
  }
  $("chat-repo").hidden = chat.log.length > 0;
  $("repo").value = chat.repo;
  $("branch").value = chat.branch;
  renderStatus();
  renderUsage();
}

const short = (tokens) => (tokens < 1000 ? String(tokens) : `${Math.round(tokens / 1000)}k`);

function renderUsage() {
  const { used = 0, limit = 0 } = chat;
  $("context").hidden = !used;
  if (!used) return;
  $("context-bar").hidden = !limit;
  if (limit) {
    const left = Math.max(0, Math.round(100 - (used / limit) * 100));
    $("context-bar").value = Math.min(1, used / limit);
    $("context-text").textContent = `${left}% context left (${short(used)} of ${short(limit)})`;
  } else {
    $("context-text").textContent = `${short(used)} tokens used. Set the context window in Settings.`;
  }
}

function renderStatus() {
  const config = activeConfig(settings);
  const repo = chat.repo && (chat.branch ? `${chat.repo}@${chat.branch}` : chat.repo);
  $("status-line").textContent = [config.label, config.model || "no model", repo, settings.web && "web"].filter(Boolean).join(" · ");
}

// ---- Sending ----

function confirmChange({ title, message, detail }) {
  const dialog = $("confirm");
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  $("confirm-detail").textContent = detail;
  return new Promise((resolve) => {
    const signal = running.signal;
    const finish = (approved) => {
      dialog.onclose = $("confirm-yes").onclick = $("confirm-no").onclick = null;
      signal.removeEventListener("abort", reject);
      if (dialog.open) dialog.close();
      resolve(approved);
    };
    const reject = () => finish(false);
    $("confirm-yes").onclick = () => finish(true);
    $("confirm-no").onclick = reject;
    dialog.onclose = reject;
    signal.addEventListener("abort", reject);
    dialog.showModal();
  });
}

function setBusy(busy) {
  $("working").hidden = !busy;
  $("send").hidden = busy;
  $("stop").hidden = !busy;
  $("new-chat").disabled = busy;
  $("compact").disabled = busy;
  $("open-settings").disabled = busy;
}

async function send() {
  const text = $("input").value.trim();
  if (!text || running) return;
  const config = activeConfig(settings);
  const problem = configProblem(config);
  if (problem) return openSettings(problem);
  if (repoProblem(chat.repo)) return note(repoProblem(chat.repo), "error");
  if (chat.repo && !settings.githubToken) return openSettings("Add a GitHub token to use a repository, or clear the repository field.");

  const first = chat.history.length === 0;
  if (!chat.log.length) {
    $("log").replaceChildren();
    $("chat-repo").hidden = true;
  }
  running = new AbortController();
  setBusy(true);
  $("input").value = "";
  const logStart = chat.log.length;
  record({ type: "user", text });
  append(element("div", "msg user", text));
  try {
    if (first) await startChat(running.signal);
    await runAgent({
      chat, config, text, ui, save: saveChat,
      tools: [
        ...githubTools(chatGithub(), confirmChange),
        ...skillTools(confirmChange),
        ...(settings.web ? webTools(webAccess(settings)) : []),
      ],
      signal: running.signal,
    });
  } catch (error) {
    ui.endText();
    const message = error.name === "AbortError" ? "Stopped." : error.message;
    if (error.restoreInput) {
      chat.log.length = logStart;
      renderLog();
      $("input").value = text;
      note(message, "error");
    } else {
      record({ type: "error", text: message });
      note(message, "error");
    }
  } finally {
    ui.endText();
    running = null;
    setBusy(false);
    saveChat();
  }
}

/** Builds the system prompt, which then stays the same for the whole chat. */
async function startChat(signal) {
  let instructions;
  try {
    instructions = await loadInstructions(chatGithub(), signal);
  } catch (error) {
    error.restoreInput = true;
    throw error;
  }
  if (instructions) ui.note(`Loaded ${instructions.path}`);
  chat.system = systemPrompt({
    github: chatGithub(), web: settings.web && Boolean(webAccess(settings)),
    skills: loadSkills(), instructions,
  });
}

async function compactNow() {
  if (running || chat.history.length < 2) return;
  running = new AbortController();
  setBusy(true);
  try {
    const config = activeConfig(settings);
    repair(chat, config.kind);
    await compact({
      chat, config, signal: running.signal,
      tools: [
        ...githubTools(chatGithub(), confirmChange),
        ...skillTools(confirmChange),
        ...(settings.web ? webTools(webAccess(settings)) : []),
      ],
    });
    ui.note("Compacted the conversation.");
  } catch (error) {
    note(error.name === "AbortError" ? "Stopped." : error.message, "error");
  } finally {
    running = null;
    setBusy(false);
    saveChat();
    renderUsage();
  }
}

// ---- Settings ----

let draft; // edited copy, so Cancel discards everything

function showProvider() {
  const id = draft.provider;
  const own = draft.providers[id];
  const ownServer = PROVIDERS[id].baseUrl === null;
  $("base-url-row").hidden = !ownServer;
  $("base-url").value = own.baseUrl;
  const cloud = id === "ollama-cloud";
  $("base-url-label").textContent = cloud ? "Relay URL" : "Server URL";
  $("base-url").placeholder = cloud ? "https://name.account.workers.dev" : "https://host/v1";
  $("cloud-help").hidden = !cloud;
  $("api-key").value = own.apiKey;
  $("model").value = own.model;
  $("context-window").value = own.context;
  $("model-list").replaceChildren();
  $("models-status").textContent = "";
  $("key-row").hidden = id === "ollama";
  $("ollama-help").hidden = id !== "ollama";
  $("key-hint").textContent = id === "ollama" ? "" : cloud
    ? "Sent to ollama.com through your relay."
    : id === "custom"
    ? "Leave the key empty if your server needs none. The server must allow requests from this page (CORS)."
    : `Stored separately for ${PROVIDERS[id].label}.`;
}

function readProvider() {
  const own = draft.providers[draft.provider];
  own.baseUrl = $("base-url").value.trim();
  own.apiKey = $("api-key").value.trim();
  own.model = $("model").value.trim();
  own.context = $("context-window").value.trim();
}

// Deleting takes effect at once, unlike the other settings.
function showSkills() {
  const skills = loadSkills();
  $("skills").replaceChildren(...skills.map((skill) => {
    const item = element("details", "tool");
    const remove = element("button", "", "Delete");
    remove.type = "button";
    remove.addEventListener("click", () => {
      if (!confirm(`Delete the skill "${skill.name}"?`)) return;
      deleteSkill(skill.name);
      showSkills();
    });
    item.append(element("summary", "", `${skill.name}: ${skill.description}`), element("pre", "", skill.instructions), remove);
    return item;
  }));
  $("no-skills").hidden = skills.length > 0;
}

function openSettings(message = "") {
  draft = structuredClone(settings);
  $("provider").value = draft.provider;
  showProvider();
  showSkills();
  $("web").checked = draft.web;
  $("github-token").value = draft.githubToken;
  $("settings-error").textContent = message;
  $("settings").showModal();
}

for (const [id, provider] of Object.entries(PROVIDERS)) {
  $("provider").append(new Option(provider.label, id));
}

$("provider").addEventListener("change", () => {
  readProvider();
  draft.provider = $("provider").value;
  showProvider();
});

$("load-models").addEventListener("click", async () => {
  readProvider();
  const config = activeConfig(draft);
  const problem = configProblem({ ...config, model: "any" });
  if (problem) return void ($("models-status").textContent = problem);
  $("models-status").textContent = "Loading…";
  try {
    const models = await listModels(config);
    if (draft.provider !== config.id) return;
    $("model-list").replaceChildren(...models.map((m) => new Option(m, m)));
    $("models-status").textContent = `${models.length} models. Clear the model field to see them all.`;
  } catch (error) {
    if (draft.provider === config.id) $("models-status").textContent = error.message;
  }
});

$("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  readProvider();
  draft.web = $("web").checked;
  draft.githubToken = $("github-token").value.trim();
  const config = activeConfig(draft);
  const badUrl = PROVIDERS[config.id].baseUrl === null && config.baseUrl &&
    !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$))/.test(config.baseUrl);
  if (badUrl) return void ($("settings-error").textContent = "The server URL must use https:// (http:// works only for localhost).");

  settings = draft;
  saveSettings(settings);
  $("settings").close();
  if (chat.identity !== chatIdentity()) {
    const hadMessages = chat.history.length > 0;
    newChat(chat);
    if (hadMessages) note("Started a new chat for the new settings.");
  } else {
    renderLog();
  }
});

$("cancel-settings").addEventListener("click", () => $("settings").close());

$("forget-keys").addEventListener("click", () => {
  if (!confirm("Remove every saved API key and the GitHub token from this browser?")) return;
  for (const own of Object.values(settings.providers)) own.apiKey = "";
  settings.githubToken = "";
  saveSettings(settings);
  $("settings").close();
  newChat();
});

for (const node of document.querySelectorAll(".origin")) node.textContent = location.origin;

$("open-settings").addEventListener("click", () => openSettings());
$("new-chat").addEventListener("click", () => newChat());
$("compact").addEventListener("click", compactNow);
$("chat-repo").addEventListener("submit", (event) => {
  event.preventDefault();
  $("input").focus();
});
$("chat-repo").addEventListener("input", () => {
  chat.repo = $("repo").value.trim();
  chat.branch = $("branch").value.trim();
  saveChat();
  renderStatus();
});
$("stop").addEventListener("click", () => running?.abort());
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  send();
});
$("input").addEventListener("keydown", (event) => {
  // Enter sends with a real keyboard; on touch screens it stays a new line.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && matchMedia("(pointer: fine)").matches) {
    event.preventDefault();
    send();
  }
});

if (!chat || chat.identity !== chatIdentity()) {
  newChat();
} else {
  repair(chat, activeConfig(settings).kind);
  renderLog();
}
