#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Run a command against a private, freshly-started Azurite.
 *
 * The wrapper owns the emulator outright: it probes for a free blob/queue/table
 * port triple, starts an in-memory Azurite on those ports, exports the matching
 * connection strings to the child, and stops the emulator on exit (including
 * SIGINT/SIGTERM). It never reuses or touches an Azurite on the default
 * :10000/:10001/:10002 ports, so a `make dev` session is left alone and every
 * test run starts from a clean store.
 *
 * Usage: node scripts/with-azurite.mjs -- <command> [args...]
 *
 * Why in-memory: Azurite's on-disk extents are append-only and never reclaimed,
 * so a persistent store grew by tens of MB per test run; in-memory is also
 * roughly twice as fast per blob op and cannot leak state between runs.
 */

import { spawn } from "node:child_process";
import net from "node:net";

const ACCOUNT = "devstoreaccount1";
// Azurite's well-known development account key.
const ACCOUNT_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

// The dev emulator's default ports; kept out of the probe range so a running
// `make dev` / `make azurite` is never selected.
const DEV_PORTS = new Set([10000, 10001, 10002]);
const PORT_RANGE_START = 22000;
const PORT_RANGE_SIZE = 20000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve true when `port` can be bound on the loopback interface. */
function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

/** Find three consecutive free ports, avoiding the dev emulator's defaults. */
async function pickPorts() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const base =
      PORT_RANGE_START + Math.floor(Math.random() * (PORT_RANGE_SIZE - 3));
    const ports = { blob: base, queue: base + 1, table: base + 2 };
    if (
      !DEV_PORTS.has(ports.blob) &&
      (await isPortFree(ports.blob)) &&
      (await isPortFree(ports.queue)) &&
      (await isPortFree(ports.table))
    ) {
      return ports;
    }
  }
  throw new Error("could not find a free blob/queue/table port triple");
}

function connectionStrings({ blob, queue, table }) {
  const prefix = `DefaultEndpointsProtocol=http;AccountName=${ACCOUNT};AccountKey=${ACCOUNT_KEY};`;
  const blobEndpoint = `BlobEndpoint=http://127.0.0.1:${blob}/${ACCOUNT};`;
  const queueEndpoint = `QueueEndpoint=http://127.0.0.1:${queue}/${ACCOUNT};`;
  const tableEndpoint = `TableEndpoint=http://127.0.0.1:${table}/${ACCOUNT};`;
  return {
    blob: prefix + blobEndpoint,
    queues: prefix + blobEndpoint + queueEndpoint + tableEndpoint,
    // One status probe per service. Azurite answers each with 400/403 when up.
    statusUrls: [
      `http://127.0.0.1:${blob}/${ACCOUNT}?comp=list`,
      `http://127.0.0.1:${queue}/${ACCOUNT}?comp=list`,
      `http://127.0.0.1:${table}/${ACCOUNT}?comp=list`,
    ],
  };
}

async function isReachable(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return [200, 400, 403].includes(response.status);
  } catch {
    return false;
  }
}

/**
 * All three services must answer before the command starts: a lost race on the
 * queue/table port would otherwise let the blob probe pass and launch the
 * command against a half-bound emulator.
 */
async function allServicesReady(urls) {
  const results = await Promise.all(urls.map((url) => isReachable(url)));
  return results.every(Boolean);
}

async function waitForAzurite(urls, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await allServicesReady(urls)) return;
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
 * Start a fresh emulator on a probed port triple, retrying a couple of times in
 * the unlikely event the probe lost the race to another process.
 */
async function startAzurite() {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const ports = await pickPorts();
    const strings = connectionStrings(ports);
    console.log(
      `[with-azurite] starting a fresh in-memory Azurite (blob :${ports.blob}, queue :${ports.queue}, table :${ports.table})`,
    );

    azurite = spawn(
      "npx",
      [
        "azurite",
        "--inMemoryPersistence",
        "--skipApiVersionCheck",
        "--silent",
        "--blobPort",
        String(ports.blob),
        "--queuePort",
        String(ports.queue),
        "--tablePort",
        String(ports.table),
      ],
      { stdio: "inherit", detached: true },
    );
    stopPromise = null;
    azurite.once("error", (error) => {
      console.error("[with-azurite] failed to start Azurite:", error.message);
      process.exit(1);
    });

    try {
      await Promise.race([
        waitForAzurite(strings.statusUrls),
        // Fail fast if the process exits (e.g. a lost port race) instead of
        // waiting out the full readiness timeout.
        new Promise((_, reject) => {
          azurite.once("exit", (code) =>
            reject(new Error(`Azurite exited during startup (code ${code ?? "signal"})`)),
          );
        }),
      ]);
      // The process can also exit in the gap between readiness and here.
      if (azurite.exitCode !== null) {
        throw new Error(`Azurite exited after becoming ready (code ${azurite.exitCode})`);
      }
      return strings;
    } catch (error) {
      lastError = error;
      await stopAzurite();
      console.warn(`[with-azurite] attempt ${attempt} failed: ${error.message}`);
    }
  }
  throw lastError;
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
  const strings = await startAzurite();

  // A signal may have arrived while Azurite was starting; shutdown() owns exit.
  if (shutdownStarted) return;

  commandChild = spawn(command[0], command.slice(1), {
    stdio: "inherit",
    env: {
      ...process.env,
      BLOB_CONNECTION_STRING: strings.blob,
      AzureWebJobsStorage: strings.queues,
    },
  });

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
