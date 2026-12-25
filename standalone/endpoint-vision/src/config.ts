import { createConfigSchematics } from "@lmstudio/sdk";

/** Per chat: which of the server's models to use. */
export const configSchematics = createConfigSchematics()
  .field(
    "model",
    "string",
    {
      displayName: "Model",
      subtitle: "The model's id on the server. Leave empty to use the first model the server lists.",
      placeholder: "e.g. qwen3-vl-32b",
    },
    "",
  )
  .build();

/** Shared by every chat: where the server is. */
export const globalConfigSchematics = createConfigSchematics()
  .field(
    "baseUrl",
    "string",
    {
      displayName: "Base URL",
      subtitle: "The server's OpenAI-compatible API, ending in /v1.",
      placeholder: "http://localhost:8080/v1",
    },
    "",
  )
  .field(
    "apiKey",
    "string",
    {
      displayName: "API Key",
      subtitle: "Leave empty if the server does not need one.",
      isProtected: true,
      placeholder: "sk-...",
    },
    "",
  )
  .build();
