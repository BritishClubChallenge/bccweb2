#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Run a command against a local Azurite, owning its lifecycle.
 *
 * If an Azurite is already reachable on :10000, the command reuses it and this
 * wrapper leaves it running (Azurite binds fixed ports, so one instance serves
 * the whole machine). Otherwise it starts a fresh in-memory Azurite, waits for
 * readiness, runs the command, and terminates the emulator on exit — including
 * SIGINT/SIGTERM. A fresh per-invocation emulator avoids the accumulate-and-hang
 * behaviour of a long-lived process.
 *
 * Usage: node scripts/with-azurite.mjs -- <command> [args...]
 *
 * Why in-memory: Azurite's on-disk extents are append-only and never reclaimed,
 * so a persistent store grew by tens of MB per test run. In-memory is also
 * roughly twice as fast per blob op.
 */

import { spawn } from "node:child_process";

const AZURITE_STATUS_URL = "http://127.0.0.1:10000/devstoreaccount1?comp=list";
const AZURITE_ARGS = [
  "azurite",
  "--inMemoryPersistence",
  "--skipApiVersionCheck",
  "--silent",
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isReachable() {
  try {
    const response = await fetch(AZURITE_STATUS_URL, {
      signal: AbortSignal.timeout(1500),
    });
    return [200, 400, 403].includes(response.status);
  } catch {
    return false;
  }
}

async function waitForAzurite(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isReachable()) return;
    await delay(250);
  }
  throw new Error("Azurite did not become ready within 30s");
}

const separator = process.argv.indexOf("--");
const command = separator === -1 ? [] : process.argv.slice(separator + 1);
if (command.length === 0) {
  console.error("Usage: node scripts/with-azurite.mjs -- <command> [args...]");
  process.exit(2);
}

/** @type {import("node:child_process").ChildProcess | null} */
let azurite = null;
/** @type {import("node:child_process").ChildProcess | null} */
let commandChild = null;
/** @type {Promise<void> | null} */
let stopPromise = null;
let shutdownStarted = false;

function signalAzurite(signal) {
  if (!azurite || azurite.exitCode !== null) return;
  try {
    // detached: true makes Azurite its own process-group leader, so signalling
    // -pid reaches the underlying node process npx spawned as well.
    process.kill(-azurite.pid, signal);
  } catch {
    azurite.kill(signal);
  }
}

function stopAzurite() {
  if (stopPromise) return stopPromise;
  if (!azurite || azurite.exitCode !== null) return Promise.resolve();
  stopPromise = (async () => {
    signalAzurite("SIGTERM");
    const exited = await Promise.race([
      new Promise((resolve) => azurite.once("exit", () => resolve(true))),
      delay(5_000).then(() => false),
    ]);
    if (exited) return;
    // Escalate, then wait for the process to actually release the port.
    signalAzurite("SIGKILL");
    await new Promise((resolve) => azurite.once("exit", resolve));
  })();
  return stopPromise;
}

/**
 * Stop the owned emulator on a terminal signal. Registered BEFORE Azurite is
 * spawned, so a Ctrl-C during startup cannot leave a detached emulator running.
 */
async function shutdown(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  if (commandChild) commandChild.kill(signal);
  await stopAzurite();
  // During startup there is no command to wait for; exit here. Once the command
  // is running, its own exit handler drives the final exit after cleanup.
  if (!commandChild) process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void shutdown(signal);
  });
}

async function main() {
  if (await isReachable()) {
    console.log("[with-azurite] reusing the Azurite already running on :10000");
  } else {
    console.log("[with-azurite] starting a fresh in-memory Azurite...");
    azurite = spawn("npx", AZURITE_ARGS, { stdio: "inherit", detached: true });
    azurite.once("error", (error) => {
      console.error("[with-azurite] failed to start Azurite:", error.message);
      process.exit(1);
    });
    await waitForAzurite();
  }

  // A signal may have arrived while Azurite was starting; shutdown() owns exit.
  if (shutdownStarted) return;

  commandChild = spawn(command[0], command.slice(1), { stdio: "inherit" });

  const code = await new Promise((resolve) => {
    commandChild.once("error", (error) => {
      console.error("[with-azurite] failed to run command:", error.message);
      resolve(127);
    });
    commandChild.once("exit", (code, signal) =>
      resolve(code ?? (signal === null ? 0 : 1)),
    );
  });

  await stopAzurite();
  process.exit(code);
}

main().catch(async (error) => {
  console.error("[with-azurite]", error.message);
  await stopAzurite();
  process.exit(1);
});
