/**
 * `addonAPI.vault` — permission-gated Vault writes for add-ons.
 *
 * Deliberately narrow: `createBox` creates a new Box with optional initial
 * entries and returns only its id, name and entry count. `openBox` only
 * switches Mosaic's UI to an existing Box's Agent Access tab. Neither method
 * can list, read, update or delete Boxes or entries, and neither grants a
 * companion access — `vault:read` and Agent Access stay in the user's hands.
 * Creation is atomic at the store level so a failed call cannot leave a
 * half-written Box behind.
 */

import { BrowserWindow } from "electron";
import { createBoxWithEntries } from "../../integrations/vault";
import { assertPlainObject, assertString, ApiValidationError, type ApiNamespace } from "./types";

function notifyMainWindows(channel: string, payload?: unknown): void {
  for (const win of BrowserWindow?.getAllWindows?.() ?? []) {
    win.webContents.send(channel, payload);
  }
}

const MAX_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 2000;
const MAX_LABEL_CHARS = 500;
const MAX_ENTRIES = 200;
const MAX_ENTRY_CHARS = 2_000_000;
const MAX_TOTAL_CHARS = 10_000_000;

export const methods: ApiNamespace = {
  createBox: {
    permission: "vault:write",
    handler: (_ctx, inputArg) => {
      const input = assertPlainObject(inputArg, "input");
      const name = assertString(input.name, "input.name").trim();
      if (!name) throw new ApiValidationError("input.name must be a non-empty string");
      if (name.length > MAX_NAME_CHARS) {
        throw new ApiValidationError(`input.name must be at most ${MAX_NAME_CHARS} characters`);
      }

      let description: string | undefined;
      if (input.description !== undefined) {
        description = assertString(input.description, "input.description").trim();
        if (description.length > MAX_DESCRIPTION_CHARS) {
          throw new ApiValidationError(`input.description must be at most ${MAX_DESCRIPTION_CHARS} characters`);
        }
      }

      const rawEntries = input.entries === undefined ? [] : input.entries;
      if (!Array.isArray(rawEntries)) throw new ApiValidationError("input.entries must be an array");
      if (rawEntries.length > MAX_ENTRIES) {
        throw new ApiValidationError(`input.entries must contain at most ${MAX_ENTRIES} entries`);
      }

      let totalChars = 0;
      const entries = rawEntries.map((raw, i) => {
        const entry = assertPlainObject(raw, `input.entries[${i}]`);
        const content = assertString(entry.content, `input.entries[${i}].content`);
        if (!content.trim()) throw new ApiValidationError(`input.entries[${i}].content must be non-empty`);
        if (content.length > MAX_ENTRY_CHARS) {
          throw new ApiValidationError(`input.entries[${i}].content is too large (max ${MAX_ENTRY_CHARS} chars)`);
        }
        totalChars += content.length;
        if (totalChars > MAX_TOTAL_CHARS) {
          throw new ApiValidationError(`input.entries total content is too large (max ${MAX_TOTAL_CHARS} chars combined)`);
        }
        let label: string | undefined;
        if (entry.label !== undefined) {
          label = assertString(entry.label, `input.entries[${i}].label`).trim();
          if (label.length > MAX_LABEL_CHARS) {
            throw new ApiValidationError(`input.entries[${i}].label is too long (max ${MAX_LABEL_CHARS} chars)`);
          }
        }
        return { content, ...(label ? { label } : {}) };
      });

      const result = createBoxWithEntries({ name, ...(description ? { description } : {}), entries });
      if (!result.success || !result.box) {
        throw new Error(result.error || "Failed to create Vault Box");
      }
      // VaultPage stays mounted across Mosaic tab switches, so tell the main
      // window to refresh its Box list even while Vault is in the background.
      notifyMainWindows("vault:changed", { boxId: result.box.id });
      return {
        id: result.box.id,
        name: result.box.name,
        entryCount: result.entryCount ?? 0,
      };
    },
  },

  openBox: {
    permission: "vault:write",
    handler: (_ctx, boxIdArg) => {
      const boxId = assertString(boxIdArg, "boxId").trim();
      if (!boxId || boxId.length > 80 || !/^box-[A-Za-z0-9-]+$/.test(boxId)) {
        throw new ApiValidationError("boxId must be a valid Vault Box id");
      }
      // UI navigation only: opens the Box on its Agent Access tab. Never
      // returns Box contents and never grants an agent access itself.
      notifyMainWindows("vault:open", { boxId, tab: "access" });
      return null;
    },
  },
};
