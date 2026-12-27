// Read-only bridge to the installed Strands setup wizard's provider discovery.
// No authored agent, model module, plugin or CLI setup is loaded by this probe.
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

async function installedRoot(binary) {
  const target = await realpath(binary);
  // Unix npm bin symlink, then Windows npm .cmd shim beside node_modules.
  for (const root of [resolve(dirname(target), ".."), join(dirname(target), "node_modules", "@strands-agents", "cli")]) {
    try {
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      if (manifest.name === "@strands-agents/cli" && manifest.version === "0.2.0") return root;
    } catch {}
  }
  throw new Error("unsupported native package");
}

const keys = {anthropic:"ANTHROPIC_API_KEY",openai:"OPENAI_API_KEY",google:"GEMINI_API_KEY",litellm:"LITELLM_API_KEY",bedrock:"AWS_BEARER_TOKEN_BEDROCK","bedrock-mantle":"AWS_BEARER_TOKEN_BEDROCK"};

function providerOf(model) {
  return typeof model === "string" && model.includes("/") ? model.split("/")[0] : "bedrock";
}

async function readConfig() {
  try {
    return JSON.parse(await readFile(join(homedir(), ".strands", "cli", "config.json"), "utf8"));
  } catch (error) {
    return error.code === "ENOENT" ? {} : undefined;
  }
}

async function probe(root) {
  const config = await readConfig();
  if (!config || typeof config !== "object" || Array.isArray(config)) return "unknown";
  if (!(config.onboarding?.version >= 1)) return "unauthorized";
  if (config.agentProject || config.profile?.modelModule) return "unknown";
  const model = config.profile?.model;
  const provider = providerOf(model);
  let fallback = "unknown";
  try {
    const {CliConfigStore} = await import(pathToFileURL(join(root,"dist","src","tui","config.js")).href);
    // memory(permissions, settings, setup) normalizes through native APIs
    // without load()'s credential cleanup writes. The native normalizer ignores
    // legacy credential strings in providers.environment, just as the CLI does.
    // Pass only the safe model string, never modules or consumer plugins.
    const store = CliConfigStore.memory({}, {}, {
      profile: typeof model === "string" ? {model} : {},
      providerEnvironment: config.providers?.environment ?? {},
    });
    const environment = store.providerEnvironment();
    const key = keys[provider];
    const configured = key && environment[key]?.value?.trim()
      || provider.startsWith("bedrock") && environment.AWS_ACCESS_KEY_ID?.value && environment.AWS_SECRET_ACCESS_KEY?.value;
    fallback = configured ? "configured" : "unknown";
    // Native Bedrock discovery can substitute static catalogs; local/custom
    // routes can expose unauthenticated inventories. Neither proves auth.
    if (!["anthropic","openai","google"].includes(provider) || !configured) return fallback;
    // A custom inference endpoint is not verified by a first-party model list.
    if (provider === "openai" && (environment.OPENAI_BASE_URL?.value || process.env.OPENAI_BASE_URL)
        || provider === "anthropic" && (environment.ANTHROPIC_BASE_URL?.value || process.env.ANTHROPIC_BASE_URL)
        || provider === "google" && (environment.GOOGLE_GEMINI_BASE_URL?.value || process.env.GOOGLE_GEMINI_BASE_URL)) return fallback;
    const {discoverProviderModels} = await import(pathToFileURL(join(root,"dist","src","tui","provider","discovery.js")).href);
    const result = await discoverProviderModels(provider, environment);
    if (result?.available === false && result.credentialRejected === true) return "unauthorized";
    if (result?.available === true && Array.isArray(result.models)
        && result.models.some(model => typeof model?.id === "string" && model.id.trim())) return "authorized";
  } catch {}
  return fallback;
}

const hosts = {OPENAI_BASE_URL:"https://api.openai.com/v1",ANTHROPIC_BASE_URL:"https://api.anthropic.com",GOOGLE_GEMINI_BASE_URL:"https://generativelanguage.googleapis.com"};
const notForAgents = /(^|[-_./:])(embed(ding)?s?|moderation|whisper|tts|transcribe|realtime|live|audio|image|nano-banana|lyria|sora|dall-e|search-api|search-preview)([-_./:]|$)/i;

function failure(result) {
  const error = String(result?.error ?? "");
  if (result?.credentialRejected || /status 401\b|security token/i.test(error)) return "rejected";
  if (/is not configured$|could not load credentials|region is missing/i.test(error)) return "signed-out";
  return /status 403\b|not authorized/i.test(error) ? "forbidden" : "unavailable";
}

// Native discovery always asks the first-party hosts. Send each key where the
// provider SDK sends it in a session, and never let it follow a redirect.
function keepKeysWithTheirEndpoint() {
  const send = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    for (const [name, host] of Object.entries(hosts)) {
      const custom = process.env[name]?.trim().replace(/\/+$/, "");
      if (custom && String(url).startsWith(host + "/")) url = custom + String(url).slice(host.length);
    }
    return send(url, {...init, redirect: "error"});
  };
}

async function list(root) {
  const config = await readConfig();
  const load = path => import(pathToFileURL(join(root, "dist", "src", "tui", path)).href);
  const {CliConfigStore, PROVIDER_LABELS} = await load("config.js");
  const environment = CliConfigStore.memory({}, {}, {providerEnvironment: config.providers?.environment ?? {}}).providerEnvironment();
  const keyed = ["anthropic", "openai", "google", "litellm", "bedrock"].filter(provider => environment[keys[provider]]?.value);
  const providers = [...new Set([providerOf(config.profile?.model), ...(config.providers?.enabled ?? []), ...keyed])].filter(provider => PROVIDER_LABELS[provider]);
  const {discoverProviderModels} = await load("provider/discovery.js");
  keepKeysWithTheirEndpoint();
  return Promise.all(providers.map(async provider => {
    const result = await discoverProviderModels(provider, environment).catch(() => undefined);
    return {
      id: provider, name: PROVIDER_LABELS[provider],
      failure: result?.available ? "" : failure(result),
      models: (result?.models ?? []).filter(({id}) => !notForAgents.test(id)).map(({id, name}) => ({id: `${provider}/${id}`, label: name, provider})),
    };
  }));
}

try {
  const root = await installedRoot(process.argv[1]);
  process.stdout.write(JSON.stringify(process.argv[2] === "models" ? await list(root) : {status: await probe(root)}));
} catch {
  process.stdout.write(JSON.stringify({status:"unknown"}));
  process.exitCode = 1;
}
