/** Where a host keeps named secrets (the Pluggy access as `pluggy`, the ChatGPT session as `chatgpt`). The desktop
 * shell backs it with an encrypted file; nothing behind it writes a secret in plain text. Values are opaque strings:
 * callers that store structured data serialise it themselves. */
export interface SecretStore {
  /** The stored value, or null when nothing is stored under that name. */
  get(name: string): Promise<string | null>;
  /** Stores the value, replacing any earlier one. */
  set(name: string, value: string): Promise<void>;
  /** Removes the value; removing a name that holds nothing is not an error. */
  delete(name: string): Promise<void>;
}

/** A SecretStore held in memory only, for tests and fakes: it forgets everything when the process ends. */
export function memorySecretStore(initial: Record<string, string> = {}): SecretStore {
  const values = new Map(Object.entries(initial));
  return {
    get: async (name) => values.get(name) ?? null,
    set: async (name, value) => { values.set(name, value); },
    delete: async (name) => { values.delete(name); },
  };
}
