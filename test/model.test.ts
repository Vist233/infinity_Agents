// The model of a run: the official providers, chosen by INFINITY_PROVIDER; the key is taken out of the environment the agents inherit.
import { describe, expect, it } from "vitest";
import { modelFromEnv } from "../bin/model.ts";

describe("modelFromEnv", () => {
  it("DeepSeek by default, and every provider key leaves the environment", () => {
    const env: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: "d", OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a", PATH: "/bin" };
    const model = modelFromEnv(env);
    expect(model).toMatchObject({ baseUrl: "https://api.deepseek.com", apiKey: "d", model: "deepseek-flash" });
    expect(env).toEqual({ PATH: "/bin" });
  });
  it("every other secret of the user leaves it too, whatever its name looks like, and ordinary variables stay", () => {
    const secret = [
      "SITE_KEY",
      "MAIL_AUTH",
      "X_AUTH_KEY_SPA",
      "CLOUD_ACCESSKEY_ID",
      "OTHER_API_KEY2",
      "HF_TOKEN",
      "PGPASSWORD",
      "MYSQL_PWD",
      "DB_PASS",
      "CLIENTSECRET",
      "ROOTPASSWD",
      "GITHUB_PAT",
      "DB_PASSWORDS",
      "CLOUD_SECRET",
      "SSH_AUTH_SOCK",
    ];
    const ordinary = ["PWD", "HOME", "TOKENIZERS_PARALLELISM", "MAX_TOKENS", "KEYBOARD_LAYOUT", "AUTHOR", "INFINITY_SLOT_LEASE_DIR", "CUDA_VISIBLE_DEVICES"];
    const env: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: "d", ...Object.fromEntries([...secret, ...ordinary].map((name) => [name, "x"])) };
    env.DATABASE_URL = "postgres://me:hunter2@db/app";
    env.PIP_EXTRA_INDEX_URL = "https://pypi.org/simple https://me:hunter2@host/simple";
    env.REPO_URL = "https://hunter2@github.com/a/b";
    env.DOCS_URL = "https://example.com/a:b@c";
    modelFromEnv(env);
    expect(Object.keys(env).sort()).toEqual([...ordinary, "DOCS_URL"].sort());
  });
  it("OpenAI or Anthropic by INFINITY_PROVIDER, and INFINITY_MODEL replaces the default model", () => {
    expect(modelFromEnv({ INFINITY_PROVIDER: "openai", OPENAI_API_KEY: "o" })).toMatchObject({ baseUrl: "https://api.openai.com/v1", model: "gpt-5" });
    expect(modelFromEnv({ INFINITY_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "a", INFINITY_MODEL: "claude-x" })).toMatchObject({ model: "claude-x" });
  });
  it("says what is missing: an unknown provider, a key that is not set", () => {
    expect(() => modelFromEnv({ INFINITY_PROVIDER: "opencode" })).toThrow(/must be one of deepseek, openai, anthropic/);
    expect(() => modelFromEnv({})).toThrow(/DEEPSEEK_API_KEY is not set/);
  });
});
