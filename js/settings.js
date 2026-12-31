import { PROVIDERS } from "./providers.js";

const KEY = "mobileagent.settings";

function defaults() {
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = { apiKey: "", model: p.defaultModel, baseUrl: p.defaultUrl ?? "" };
  }
  return { provider: "ollama", providers, web: false, github: { repo: "", branch: "", token: "" } };
}

export function loadSettings() {
  const base = defaults();
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(KEY));
  } catch {
    saved = null;
  }
  if (!saved) return base;
  for (const id of Object.keys(base.providers)) Object.assign(base.providers[id], saved.providers?.[id]);
  Object.assign(base.github, saved.github);
  base.web = saved.web === true;
  if (PROVIDERS[saved.provider]) base.provider = saved.provider;
  return base;
}

export function saveSettings(settings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

/** The Ollama server address without its /v1 suffix, or "" if none is set. */
export function ollamaServer(settings) {
  return settings.providers.ollama.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** The settings of the selected provider, flattened for use. */
export function activeConfig(settings) {
  const id = settings.provider;
  const own = settings.providers[id];
  const provider = PROVIDERS[id];
  let baseUrl = (provider.baseUrl ?? own.baseUrl).replace(/\/+$/, "");
  // Accept the plain server address that Ollama prints.
  if (id === "ollama" && baseUrl && !baseUrl.endsWith("/v1")) baseUrl += "/v1";
  return {
    id,
    label: provider.label,
    kind: provider.kind,
    apiKey: own.apiKey,
    model: own.model,
    // Hosted providers have fixed URLs, so their saved keys can't be sent elsewhere.
    baseUrl,
  };
}

/** Returns why the configuration can't be used, or "" when it can. */
export function configProblem(config) {
  if (!config.baseUrl) return "Enter a base URL.";
  if (PROVIDERS[config.id].needsKey && !config.apiKey) return `Enter your ${config.label} API key.`;
  if (!config.model) return "Choose a model.";
  return "";
}
