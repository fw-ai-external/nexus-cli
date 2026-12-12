import { FIREWORKS_OPENAI_BASE_URL } from "../../fireworks/model-id.mjs";

/** Factory keeps its settings in `~/.factory` (`%USERPROFILE%\.factory` on Windows). */
export const DROID_HOME_RELATIVE_DIR = ".factory";
export const DROID_SETTINGS_FILENAME = "settings.json";
export const DROID_DATA_RELATIVE_DIR = ".nexus/factory";

/**
 * Factory's provider for an OpenAI Chat Completions endpoint; its BYOK
 * provider table lists Fireworks under it at the `/inference/v1` base.
 */
export const DROID_PROVIDER = "generic-chat-completion-api";
export const DROID_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;
export const DROID_API_KEY_ENV = "FIREWORKS_API_KEY";

/**
 * Every `customModels` row `on` writes has an id under this prefix, and no
 * other row does: it is how `off`, status, and key rotation tell Nexus's rows
 * from the user's own. Droid requires custom ids to start with `custom:` and
 * accepts them in `/model`, the top-level `model` default, and
 * `droid exec --model`.
 */
export const DROID_NEXUS_ID_PREFIX = "custom:nexus/";
