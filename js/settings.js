import { PROVIDERS } from "./providers.js";

const KEY = "mobileagent.settings";

function defaults() {
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = { apiKey: "", model: p.defaultModel, baseUrl: "" };
  }
  return { provider: "anthropic", providers, github: { repo: "", branch: "", token: "" } };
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
  if (PROVIDERS[saved.provider]) base.provider = saved.provider;
  return base;
}

export function saveSettings(settings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

/** The settings of the selected provider, flattened for use. */
export function activeConfig(settings) {
  const id = settings.provider;
  const own = settings.providers[id];
  const provider = PROVIDERS[id];
  return {
    id,
    label: provider.label,
    kind: provider.kind,
    apiKey: own.apiKey,
    model: own.model,
    // Only the custom provider takes a URL from the user, so a saved key
    // for a named provider can never be sent anywhere else.
    baseUrl: (provider.baseUrl ?? own.baseUrl).replace(/\/+$/, ""),
  };
}

/** Returns why the configuration can't be used, or "" when it can. */
export function configProblem(config) {
  if (!config.baseUrl) return "Enter a base URL.";
  if (PROVIDERS[config.id].needsKey && !config.apiKey) return `Enter your ${config.label} API key.`;
  if (!config.model) return "Choose a model.";
  return "";
}
