import type { SecretStore } from "@saldo/core/secrets";
import type { SyncService } from "@saldo/core/sync-service";
import type { AssistantService } from "@saldo/assistant/types";

/** What a host process (the desktop backend) lends the web app. Without it `createApp` serves exactly the plain
 * `saldo serve` API: the settings, sync and chat routes exist only when a host provides them. */
export interface HostServices {
  secrets: SecretStore;
  sync: SyncService;
  /** Present when the host can run chat; without it the chat routes and page stay off. */
  assistant?: AssistantService;
  /** The desktop shell's own controls. */
  shell?: { version: string; startAtLogin(): Promise<boolean>; setStartAtLogin(on: boolean): Promise<boolean> };
  /** When set, every /api request must carry it in the `X-Saldo-Token` header, or is answered 401 before any handler
   * runs (desktop sets one per launch). At least 16 characters; `createApp` refuses a shorter one. */
  apiToken?: string;
}
