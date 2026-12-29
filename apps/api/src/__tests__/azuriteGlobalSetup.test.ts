// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from "vitest";
import { isLocalAzurite } from "./helpers/azuriteGlobalSetup.js";

// The sweep deletes test-* containers, so the local check must never be fooled
// by a remote host that merely contains "127.0.0.1" or "localhost".
describe("isLocalAzurite", () => {
  it.each([
    "BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;",
    "DefaultEndpointsProtocol=http;BlobEndpoint=http://localhost:10000/devstoreaccount1;",
    "blobendpoint=http://127.0.0.1:10000/devstoreaccount1",
  ])("accepts %s", (connectionString) => {
    expect(isLocalAzurite(connectionString)).toBe(true);
  });

  it.each([
    "BlobEndpoint=https://127.0.0.1.example/devstoreaccount1;",
    "BlobEndpoint=https://localhost.evil.test/devstoreaccount1;",
    "BlobEndpoint=https://acct.blob.core.windows.net/;",
    "UseDevelopmentStorage=true",
    "",
  ])("rejects %s", (connectionString) => {
    expect(isLocalAzurite(connectionString)).toBe(false);
  });
});
