import { FIREWORKS_OPENAI_BASE_URL } from "../../fireworks/model-id.mjs";

/**
 * Pi Roam (a desktop app with its own Pi server) reads pi's
 * models.json from its own server's config folder, never `~/.pi/agent` (the
 * `pi` CLI's) nor `~/.config/pi/` itself. `default` is the Pi the app starts.
 */
export const PI_ROAM_CONFIG_RELATIVE_DIR = ".config/pi/server/default";
export const PI_ROAM_MODELS_FILENAME = "models.json";
export const PI_ROAM_DATA_RELATIVE_DIR = ".nexus/pi-roam";

/**
 * Not one of pi-ai's provider ids, so Roam makes it a compatible endpoint
 * whose models are this entry's alone, apart from any Fireworks sign-in the
 * user made in the app.
 */
export const PI_ROAM_PROVIDER_ID = "fireworks-nexus";
export const PI_ROAM_PROVIDER_NAME = "Fireworks (Nexus)";
export const PI_ROAM_API = "openai-completions";
export const PI_ROAM_FIREWORKS_BASE_URL = FIREWORKS_OPENAI_BASE_URL;
export const PI_ROAM_API_KEY_ENV = "FIREWORKS_API_KEY";
