// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * The brief hash/material-field helpers moved into `lib/roundBrief.ts`
 * (issue #287). This module is a one-way re-export only, so `ledger.ts`,
 * the handlers and the brief-version tests keep their existing import path;
 * `roundBrief.ts` never imports from here (that would close a runtime cycle).
 */
export {
  MATERIAL_BRIEF_FIELDS,
  computeBriefHash,
  diffMaterialFields,
} from "../roundBrief.js";
