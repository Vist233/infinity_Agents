import { type ModelConfig, compatPresets } from "sakura-agent";

/**
 * The providers a run can use: the official APIs of DeepSeek (the default), OpenAI and Anthropic (its OpenAI-compatible endpoint), the same built-ins as
 * sakuracode. INFINITY_PROVIDER picks one, INFINITY_MODEL replaces its default model. The key comes from the environment once and goes nowhere else.
 */
const PROVIDERS = {
  deepseek: {
    keyEnv: "DEEPSEEK_API_KEY",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    contextWindow: 128_000,
    compat: compatPresets["deepseek-flash"],
  },
  openai: { keyEnv: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1", model: "gpt-5", contextWindow: 400_000, compat: compatPresets.openai },
  anthropic: {
    keyEnv: "ANTHROPIC_API_KEY",
    baseUrl: "https://api.anthropic.com/v1/",
    model: "claude-sonnet-5-5",
    contextWindow: 200_000,
    compat: compatPresets.anthropic,
  },
} as const;

export type ProviderName = keyof typeof PROVIDERS;
export const PROVIDER_NAMES = Object.keys(PROVIDERS) as ProviderName[];

/** A variable whose name says that it is a secret (judged by the words between the underscores), or whose value is an address with a password in it. */
const SECRET_NAME =
  /(?:^|_)(?:[A-Z]*KEYS?|[A-Z]*SECRETS?|[A-Z]*TOKEN|[A-Z]*PASSWORDS?|PASS|[A-Z]*PASSWD|PAT|PASSPHRASE|CREDENTIALS?|AUTH|COOKIES?)(?:_|\d|$)|_PWD$/i;
const ADDRESS_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@|https?:\/\/[^/\s@]+@/i;

/**
 * Picks the provider, keeps its key in the model configuration and removes every secret from the environment the agents' commands inherit: an agent that runs `env` sends
 * what it sees to the model provider (docs/decisions.md 84). What the evaluator gets is its own matter (src/evaluation.ts).
 */
export function modelFromEnv(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const name = (env.INFINITY_PROVIDER || "deepseek") as ProviderName;
  const provider = PROVIDERS[name];
  if (!provider) throw new Error(`INFINITY_PROVIDER must be one of ${PROVIDER_NAMES.join(", ")} (it is "${env.INFINITY_PROVIDER}")`);
  const apiKey = env[provider.keyEnv];
  if (!apiKey)
    throw new Error(`${provider.keyEnv} is not set (the key of the ${name} provider; INFINITY_PROVIDER chooses another: ${PROVIDER_NAMES.join(", ")})`);
  for (const [variable, value] of Object.entries(env)) if (SECRET_NAME.test(variable) || ADDRESS_WITH_PASSWORD.test(value ?? "")) delete env[variable];
  return { baseUrl: provider.baseUrl, apiKey, model: env.INFINITY_MODEL || provider.model, contextWindow: provider.contextWindow, compat: provider.compat };
}
