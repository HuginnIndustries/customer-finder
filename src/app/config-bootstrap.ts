// spec-M32 app/config-bootstrap — what the container must know from the stored config *before* the settings service
// starts: the secret backend choice (spec-R021), because `SettingsService.init()` already lists the secrets. Pure
// over the stored row: the same migration and validation as the settings service; anything unreadable → `auto`
// (the settings service then reports the real error when it loads the config).
import type { Store } from "../ports/store.js";
import { migrateConfig, validateConfig } from "../services/settings/index.js";

export type SecretBackendChoice = "auto" | "keychain" | "file";

export function storedSecretBackend(store: Store): SecretBackendChoice {
  const row = store.repos.config.load();
  if (row === null) return "auto";
  const m = migrateConfig(row.value, row.configVersion);
  if (!m.ok) return "auto";
  const v = validateConfig(m.value);
  return v.ok ? v.config.secrets.backend : "auto";
}
