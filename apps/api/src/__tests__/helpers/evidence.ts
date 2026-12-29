// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Opt-in evidence capture.
 *
 * Some tests can dump human-readable artefacts (burst logs, request traces) for
 * a specific issue or plan. That is a developer/agent convenience, not a test
 * assertion, and writing into the repository makes the suite non-hermetic.
 * Capture is therefore OFF by default: it only reads/writes when
 * `BCC_EVIDENCE_DIR` names an output directory. CI leaves it unset.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

function evidenceDir(): string | null {
  const dir = process.env["BCC_EVIDENCE_DIR"]?.trim();
  return dir ? dir : null;
}

export async function writeEvidence(name: string, content: string): Promise<void> {
  const dir = evidenceDir();
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), content);
}

export async function readEvidence(name: string): Promise<string | null> {
  const dir = evidenceDir();
  if (!dir) return null;
  try {
    return await readFile(path.join(dir, name), "utf8");
  } catch {
    return null;
  }
}
