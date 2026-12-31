import { PROVIDERS } from "./providers.js";

const KEY = "mobileagent.settings";

function defaults() {
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = { apiKey: "", model: p.defaultModel, baseUrl: p.defaultUrl ?? "", context: "" };
  }
  return { provider: "ollama-cloud", providers, web: false, githubToken: "", maxSteps: 25, autoApprove: false, background: false };
}

export const clampSteps = (value) => Math.min(500, Math.max(1, Math.round(Number(value)) || 25));

export function loadSettings() {
  const base = defaults();
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(KEY));
  } catch {
    saved = null;
  }
  if (!saved) return base;
  for (const id of Object.keys(base.providers)) {
    const { baseUrl } = base.providers[id];
    Object.assign(base.providers[id], saved.providers?.[id]);
    base.providers[id].baseUrl ||= baseUrl;
  }
  base.githubToken = saved.githubToken ?? saved.github?.token ?? "";
  base.web = saved.web === true;
  base.autoApprove = saved.autoApprove === true;
  base.background = saved.background === true;
  base.maxSteps = clampSteps(saved.maxSteps);
  if (PROVIDERS[saved.provider]) base.provider = saved.provider;
  return base;
}

export function saveSettings(settings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

const serverRoot = (url) => url.replace(/\/+$/, "").replace(/\/v1$/, "");

/**
 * Where web search and fetch requests go: {base, apiKey}, or null if nowhere.
 * Your own Ollama server if it is the selected provider or no cloud access is set up.
 */
export function webAccess(settings) {
  const cloud = settings.providers["ollama-cloud"];
  const local = serverRoot(settings.providers.ollama.baseUrl);
  if (settings.provider !== "ollama" && cloud.apiKey && cloud.baseUrl) {
    return { base: `${serverRoot(cloud.baseUrl)}/api`, apiKey: cloud.apiKey };
  }
  if (settings.provider === "ollama-cloud" || !local) return null;
  return { base: `${local}/api/experimental`, apiKey: "" };
}

/** The settings of the selected provider, flattened for use. */
export function activeConfig(settings) {
  const id = settings.provider;
  const own = settings.providers[id];
  const provider = PROVIDERS[id];
  let baseUrl = (provider.baseUrl ?? own.baseUrl).replace(/\/+$/, "");
  // Accept a plain server address for either kind of Ollama.
  if (id.startsWith("ollama") && baseUrl) baseUrl = `${serverRoot(baseUrl)}/v1`;
  return {
    id,
    label: provider.label,
    kind: provider.kind,
    apiKey: own.apiKey,
    model: own.model,
    context: Number(own.context) || 0, // set by the user; 0 means detect it
    // Hosted providers have fixed URLs, so their saved keys can't be sent elsewhere.
    baseUrl,
  };
}

/** Returns why the configuration can't be used, or "" when it can. */
export function configProblem(config) {
  if (!config.baseUrl) return config.id === "ollama-cloud" ? "Enter your relay URL." : "Enter a server URL.";
  if (PROVIDERS[config.id].needsKey && !config.apiKey) return `Enter your ${config.id === "ollama-cloud" ? "Ollama" : config.label} API key.`;
  if (!config.model) return "Choose a model.";
  return "";
}
