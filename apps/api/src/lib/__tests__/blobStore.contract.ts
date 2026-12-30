// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
/**
 * Shared storage-adapter contract suite.
 *
 * Invoked by `blobStore.azure.test.ts` (real Azurite, Azure adapter) and
 * `blobStore.memory.test.ts` (in-memory adapter, no emulator) with identical
 * cases and assertions so the two implementations cannot drift. Only the
 * facade (`blob.ts`, `blobJson.ts`, `recordTransaction.ts`) is exercised.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as z from "zod/v4";
import {
  ensureJsonIndexBlob,
  ensurePrivateJsonIndexBlob,
  getBlobClient,
  getBlockBlobClient,
  getContainerClient,
  getPrivateBlobClient,
  getPrivateBlockBlobClient,
  readBlob,
  withLease,
  withPrivateLease,
  withPrivateLeaseRetry,
  writeBlob,
  writePrivateBlob,
} from "../blob.js";
import { readJson, writePrivateJson } from "../blobJson.js";
import { BlobShapeError } from "../http.js";
import { runTransaction, withRoundAndBriefLease } from "../recordTransaction.js";
import { briefPath, roundPath } from "../roundPaths.js";

export interface ContractTelemetryEvent {
  readonly name?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
}

export interface BlobStoreContractOptions {
  readonly label: string;
  readonly telemetry: {
    readonly trackEvent: (event: ContractTelemetryEvent) => void;
    readonly events: readonly ContractTelemetryEvent[];
    readonly clear: () => void;
  };
}

function statusOf(error: unknown): {
  name?: string;
  statusCode?: number;
  code?: string;
} {
  return error as { name?: string; statusCode?: number; code?: string };
}

async function streamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function runBlobStoreContract(options: BlobStoreContractOptions): void {
  const { telemetry } = options;
  const uid = (): string => randomUUID().slice(0, 8);

  describe(`blob store contract (${options.label})`, () => {
    describe("bytes and CRUD", () => {
      it("writes, streams, buffers, exists and deletes raw bytes", async () => {
        const path = `contract/crud-${uid()}.json`;
        await writeBlob(path, { hello: "world" });

        const client = getBlockBlobClient(path);
        await expect(client.exists()).resolves.toBe(true);

        const response = await client.download();
        const text = await streamText(response.readableStreamBody!);
        expect(JSON.parse(text)).toEqual({ hello: "world" });
        expect(response.etag).toBeTruthy();

        const buffer = await client.downloadToBuffer();
        expect(JSON.parse(buffer.toString("utf8"))).toEqual({ hello: "world" });

        await client.deleteIfExists();
        await expect(client.exists()).resolves.toBe(false);
        await client.deleteIfExists();
        await expect(client.exists()).resolves.toBe(false);

        const missing = await client.delete().catch((err: unknown) => err);
        expect(statusOf(missing)).toMatchObject({
          name: "RestError",
          statusCode: 404,
          code: "BlobNotFound",
        });
      });

      it("stores metadata/contentType, replaces metadata on overwrite and rotates ETags", async () => {
        const path = `contract/meta-${uid()}.bin`;
        const client = getBlockBlobClient(path);
        const first = await client.uploadData(Buffer.from("one"), {
          blobHTTPHeaders: { blobContentType: "text/plain" },
          metadata: { a: "1", b: "2" },
        });
        const firstProps = await client.getProperties();
        expect(firstProps.contentType).toBe("text/plain");
        expect(firstProps.metadata).toEqual({ a: "1", b: "2" });
        expect(firstProps.etag).toBe(first.etag);
        expect(firstProps.contentLength).toBe(3);
        expect(firstProps.lastModified).toBeInstanceOf(Date);

        const second = await client.uploadData(Buffer.from("two"), {
          blobHTTPHeaders: { blobContentType: "application/json" },
          metadata: { c: "3" },
        });
        const secondProps = await client.getProperties();
        expect(second.etag).not.toBe(first.etag);
        expect(secondProps.metadata).toEqual({ c: "3" });
        expect(secondProps.contentType).toBe("application/json");
        expect((secondProps.lastModified?.getTime() ?? 0)).toBeGreaterThanOrEqual(
          firstProps.lastModified?.getTime() ?? 0,
        );

        await client.setMetadata({ d: "4" });
        const thirdProps = await client.getProperties();
        expect(thirdProps.metadata).toEqual({ d: "4" });
        expect(thirdProps.etag).not.toBe(second.etag);
      });

      it("isolates public and private containers", async () => {
        const path = `contract/iso-${uid()}.json`;
        await writeBlob(path, { where: "public" });
        await writePrivateBlob(path, { where: "private" });

        expect(await readBlob(getBlobClient(path))).toEqual({ where: "public" });
        expect(await readBlob(getPrivateBlobClient(path))).toEqual({
          where: "private",
        });

        await getBlobClient(path).deleteIfExists();
        await getPrivateBlobClient(path).deleteIfExists();
      });

      it("keeps the path guard in the facade", () => {
        let guardError: unknown;
        try {
          getBlobClient("../evil.json");
        } catch (err: unknown) {
          guardError = err;
        }
        expect(statusOf(guardError)).toMatchObject({
          name: "HttpError",
          code: "INVALID_BLOB_PATH",
        });
        expect((guardError as { status?: number }).status).toBe(400);
      });
    });

    describe("JSON and schema layer", () => {
      const PersonSchema = z.object({ name: z.string() });
      const StrictPersonSchema = z.object({ name: z.string() }).strict();

      it("heals on read and emits blob.healed", async () => {
        const path = `contract/heal-${uid()}.json`;
        await writePrivateBlob(path, { name: "Ada", junk: true });
        telemetry.clear();

        const parsed = await readJson(
          getPrivateBlobClient(path),
          PersonSchema,
          path,
        );
        expect(parsed).toEqual({ name: "Ada" });
        expect(
          telemetry.events.some((event) => event.name === "blob.healed"),
        ).toBe(true);
        await getPrivateBlobClient(path).deleteIfExists();
      });

      it("throws BlobShapeError for an invalid shape", async () => {
        const path = `contract/shape-${uid()}.json`;
        await writePrivateBlob(path, { name: 42 });

        await expect(
          readJson(getPrivateBlobClient(path), PersonSchema, path),
        ).rejects.toBeInstanceOf(BlobShapeError);
        await getPrivateBlobClient(path).deleteIfExists();
      });

      it("honours observe/enforce write modes and create-only writes", async () => {
        const path = `contract/mode-${uid()}.json`;
        const previous = process.env["BLOB_SCHEMA_MODE"];
        try {
          process.env["BLOB_SCHEMA_MODE"] = "observe";
          await writePrivateJson(
            path,
            StrictPersonSchema,
            { name: "Ada", extra: "kept" } as never,
            undefined,
            { ifNoneMatch: "*" },
          );
          expect(await readBlob(getPrivateBlobClient(path))).toEqual({
            name: "Ada",
            extra: "kept",
          });

          const conflict = await writePrivateJson(
            path,
            StrictPersonSchema,
            { name: "Grace" },
            undefined,
            { ifNoneMatch: "*" },
          ).catch((err: unknown) => err);
          expect(statusOf(conflict)).toMatchObject({
            name: "RestError",
            statusCode: 409,
            code: "BlobAlreadyExists",
          });

          process.env["BLOB_SCHEMA_MODE"] = "enforce";
          await expect(
            writePrivateJson(path, StrictPersonSchema, {
              name: "Ada",
              extra: "x",
            } as never),
          ).rejects.toBeInstanceOf(BlobShapeError);
        } finally {
          if (previous === undefined) delete process.env["BLOB_SCHEMA_MODE"];
          else process.env["BLOB_SCHEMA_MODE"] = previous;
          await getPrivateBlobClient(path).deleteIfExists();
        }
      });

      it("ensure*JsonIndexBlob seeds only when absent", async () => {
        const publicPath = `contract/index-${uid()}.json`;
        const privatePath = `contract/pindex-${uid()}.json`;
        await ensureJsonIndexBlob(publicPath, "[]");
        await ensureJsonIndexBlob(publicPath, '["changed"]');
        expect(await readBlob(getBlobClient(publicPath))).toEqual([]);

        await ensurePrivateJsonIndexBlob(privatePath, "{}");
        await ensurePrivateJsonIndexBlob(privatePath, '{"changed":true}');
        expect(await readBlob(getPrivateBlobClient(privatePath))).toEqual({});

        await getBlobClient(publicPath).deleteIfExists();
        await getPrivateBlobClient(privatePath).deleteIfExists();
      });
    });

    describe("conditions and ETags", () => {
      it("enforces ifNoneMatch create-only, lease-before-condition and ifMatch CAS", async () => {
        const path = `contract/cond-${uid()}.json`;
        const client = getBlockBlobClient(path);

        await client.uploadData(Buffer.from("v1"), {
          conditions: { ifNoneMatch: "*" },
        });

        const unleasedConflict = await client
          .uploadData(Buffer.from("v2"), { conditions: { ifNoneMatch: "*" } })
          .catch((err: unknown) => err);
        expect(statusOf(unleasedConflict)).toMatchObject({
          name: "RestError",
          statusCode: 409,
          code: "BlobAlreadyExists",
        });

        const leaseId = await withLease(path, async (id) => {
          const leasedConflict = await client
            .uploadData(Buffer.from("v2"), {
              conditions: { ifNoneMatch: "*" },
            })
            .catch((err: unknown) => err);
          expect(statusOf(leasedConflict)).toMatchObject({
            statusCode: 412,
            code: "LeaseIdMissing",
          });
          // With the matching lease the create-only precondition still fails
          // with BlobAlreadyExists (Azure/Azurite return 409 here).
          const leaseAndCondition = await client
            .uploadData(Buffer.from("v2"), {
              conditions: { ifNoneMatch: "*", leaseId: id },
            })
            .catch((err: unknown) => err);
          expect(statusOf(leaseAndCondition)).toMatchObject({
            statusCode: 409,
            code: "BlobAlreadyExists",
          });
          return id;
        });
        expect(leaseId).toBeTruthy();

        const beforeProps = await client.getProperties();
        const current = beforeProps.etag!;
        await client.uploadData(Buffer.from("v2"), {
          conditions: { ifMatch: current },
        });
        const mismatch = await client
          .uploadData(Buffer.from("v3"), { conditions: { ifMatch: current } })
          .catch((err: unknown) => err);
        expect(statusOf(mismatch)).toMatchObject({
          name: "RestError",
          statusCode: 412,
          code: "ConditionNotMet",
        });

        await client.deleteIfExists();
      });
    });

    describe("leases", () => {
      it("acquires, holds, renews, breaks and releases with Azure error codes", async () => {
        const missingPath = `contract/lease-missing-${uid()}.json`;
        const missing = await getBlockBlobClient(missingPath)
          .getBlobLeaseClient()
          .acquireLease(30)
          .catch((err: unknown) => err);
        expect(statusOf(missing)).toMatchObject({
          name: "RestError",
          statusCode: 404,
          code: "BlobNotFound",
        });

        const path = `contract/lease-${uid()}.json`;
        await writeBlob(path, { leased: true });
        const client = getBlockBlobClient(path);

        const leaseClient = client.getBlobLeaseClient();
        const acquired = await leaseClient.acquireLease(30);
        expect(acquired.leaseId).toBeTruthy();
        expect((await client.getProperties()).leaseState).toBe("leased");

        const contention = await client
          .getBlobLeaseClient()
          .acquireLease(30)
          .catch((err: unknown) => err);
        expect(statusOf(contention)).toMatchObject({
          statusCode: 409,
          code: "LeaseAlreadyPresent",
        });

        const wrongWrite = await client
          .uploadData(Buffer.from("{}"), {
            conditions: { leaseId: "not-the-lease" },
          })
          .catch((err: unknown) => err);
        expect(statusOf(wrongWrite)).toMatchObject({
          name: "RestError",
          statusCode: 412,
        });

        const wrongRenew = await client
          .getBlobLeaseClient("wrong-lease")
          .renewLease()
          .catch((err: unknown) => err);
        expect([409, 412]).toContain(statusOf(wrongRenew).statusCode);

        await leaseClient.renewLease();
        await leaseClient.releaseLease();
        expect((await client.getProperties()).leaseState).toBe("available");

        const againLease = client.getBlobLeaseClient();
        const secondLease = await againLease.acquireLease(30);
        expect(secondLease.leaseId).toBeTruthy();
        const wrongDelete = await client
          .delete({ conditions: { leaseId: "wrong-lease" } })
          .catch((err: unknown) => err);
        expect(statusOf(wrongDelete)).toMatchObject({ statusCode: 412 });
        await againLease.releaseLease();

        await client.deleteIfExists();

        const breakPath = `contract/lease-break-${uid()}.json`;
        await writeBlob(breakPath, { lease: "break" });
        const again = getBlockBlobClient(breakPath).getBlobLeaseClient();
        const second = await again.acquireLease(30);
        expect(second.leaseId).toBeTruthy();
        await expect(again.breakLease()).resolves.not.toThrow();
      });

      it("runs withPrivateLease and withPrivateLeaseRetry and releases the lease", async () => {
        const path = `contract/privlease-${uid()}.json`;
        await writePrivateBlob(path, { seeded: true });
        const seen = await withPrivateLease(path, async (leaseId) => {
          expect(
            (await getPrivateBlockBlobClient(path).getProperties()).leaseState,
          ).toBe("leased");
          return leaseId;
        });
        expect(seen).toBeTruthy();

        await withPrivateLeaseRetry(path, async (leaseId) => {
          await writePrivateBlob(path, { updated: true }, leaseId);
        });
        expect(await readBlob(getPrivateBlobClient(path))).toEqual({
          updated: true,
        });
        expect(
          (await getPrivateBlockBlobClient(path).getProperties()).leaseState,
        ).toBe("available");
        await getPrivateBlobClient(path).deleteIfExists();
      });
    });

    describe("listing and containers", () => {
      it("lists matching names sorted lexicographically and isolates containers", async () => {
        const prefix = `contract/list-${uid()}/`;
        await writeBlob(`${prefix}b.json`, { n: 2 });
        await writeBlob(`${prefix}a.json`, { n: 1 });
        await writeBlob(`${prefix}nested/c.json`, { n: 3 });
        await writePrivateBlob(`${prefix}private.json`, { n: 4 });

        const publicNames: string[] = [];
        for await (const item of getContainerClient("public").listBlobsFlat({
          prefix,
        })) {
          publicNames.push(item.name);
        }
        expect(publicNames).toEqual([
          `${prefix}a.json`,
          `${prefix}b.json`,
          `${prefix}nested/c.json`,
        ]);

        const privateNames: string[] = [];
        for await (const item of getContainerClient("private").listBlobsFlat({
          prefix,
        })) {
          privateNames.push(item.name);
        }
        expect(privateNames).toEqual([`${prefix}private.json`]);
      });

      it("creates containers idempotently", async () => {
        await getContainerClient("public").createIfNotExists({ access: "blob" });
        await getContainerClient("private").createIfNotExists();
      });
    });

    describe("append, copy and metadata", () => {
      it("creates an append blob and concatenates append blocks", async () => {
        const path = `contract/append-${uid()}.jsonl`;
        const client = getContainerClient("private").getAppendBlobClient(path);
        await client.create({
          blobHTTPHeaders: { blobContentType: "application/x-ndjson" },
          conditions: { ifNoneMatch: "*" },
        });
        const second = await client.create({ conditions: { ifNoneMatch: "*" } }).catch((err: unknown) => err);
        expect(statusOf(second)).toMatchObject({ statusCode: 409 });

        await client.appendBlock("one\n", 4);
        await client.appendBlock("two\n", 4);
        const response = await client.download();
        expect(await streamText(response.readableStreamBody!)).toBe("one\ntwo\n");
        await getPrivateBlobClient(path).deleteIfExists();
      });

      it("copies bytes/metadata/contentType and enforces destination conditions", async () => {
        const source = `contract/copy-src-${uid()}.json`;
        const dest = `contract/copy-dst-${uid()}.json`;
        await getBlockBlobClient(source).uploadData(Buffer.from('{"copied":1}'), {
          blobHTTPHeaders: { blobContentType: "application/json" },
          metadata: { origin: "source" },
        });

        const poller = await getBlobClient(dest).beginCopyFromURL(
          getBlockBlobClient(source).url,
          { intervalInMs: 10 },
        );
        await poller.pollUntilDone();
        const props = await getBlobClient(dest).getProperties();
        expect(props.metadata).toEqual({ origin: "source" });
        expect(props.contentType).toBe("application/json");
        expect(await readBlob(getBlobClient(dest))).toEqual({ copied: 1 });

        const missingSource = await getBlobClient(dest)
          .beginCopyFromURL(
            getBlockBlobClient(`contract/missing-${uid()}.json`).url,
          )
          .catch((err: unknown) => err);
        expect(statusOf(missingSource)).toMatchObject({
          name: "RestError",
          statusCode: 404,
          code: "BlobNotFound",
        });

        const conditionFailure = await getBlobClient(dest)
          .beginCopyFromURL(getBlockBlobClient(source).url, {
            conditions: { ifNoneMatch: "*" },
          })
          .catch((err: unknown) => err);
        expect(statusOf(conditionFailure)).toMatchObject({ statusCode: 409 });

        await getBlobClient(source).deleteIfExists();
        await getBlobClient(dest).deleteIfExists();
      });

      it("requires a lease for setMetadata on a leased blob", async () => {
        const path = `contract/meta-lease-${uid()}.json`;
        await writeBlob(path, { ok: true });
        await withLease(path, async (leaseId) => {
          const denied = await getBlockBlobClient(path)
            .setMetadata({ x: "1" })
            .catch((err: unknown) => err);
          expect(statusOf(denied)).toMatchObject({ statusCode: 412 });
          await getBlockBlobClient(path).setMetadata(
            { x: "1" },
            { conditions: { leaseId } },
          );
        });
        expect((await getBlockBlobClient(path).getProperties()).metadata).toEqual({
          x: "1",
        });
        await getBlobClient(path).deleteIfExists();
      });
    });

    describe("transaction parity", () => {
      it("ensures before leasing, holds leases in body, releases after", async () => {
        const id = uid();
        const publicPath = `contract/tx-public-${id}.json`;
        const privatePath = `contract/tx-private-${id}.json`;
        const events: string[] = [];
        await writePrivateBlob(privatePath, { value: "original" });
        await writeBlob(publicPath, { value: "original" });

        const result = await runTransaction(
          [
            {
              path: privatePath,
              container: "private",
              ensure: async () => {
                events.push("ensure-private");
                await writePrivateBlob(privatePath, { value: "original" }, undefined, {
                  ifNoneMatch: "*",
                }).catch(() => undefined);
              },
            },
            { path: publicPath, container: "public" },
          ],
          async (tx) => {
            events.push("body");
            const publicLease = tx.leaseId(publicPath);
            const privateLease = tx.leaseId(privatePath);
            expect(publicLease).toBeTruthy();
            expect(privateLease).toBeTruthy();
            const busy = await getBlockBlobClient(publicPath)
              .getBlobLeaseClient()
              .acquireLease(30)
              .catch((err: unknown) => err);
            expect(statusOf(busy)).toMatchObject({ statusCode: 409 });

            await tx.write(privatePath, (leaseId) =>
              writePrivateBlob(privatePath, { value: "updated" }, leaseId),
            );
            return "done";
          },
        );

        expect(result).toBe("done");
        expect(events[0]).toBe("ensure-private");
        expect(events).toContain("body");
        expect(await readBlob(getPrivateBlobClient(privatePath))).toEqual({
          value: "updated",
        });
        expect(
          (await getPrivateBlockBlobClient(privatePath).getProperties()).leaseState,
        ).toBe("available");
        await getPrivateBlobClient(privatePath).deleteIfExists();
        await getBlobClient(publicPath).deleteIfExists();
      });

      it("restores compensable bytes byte-exact on body failure", async () => {
        const id = uid();
        const path = `contract/tx-comp-${id}.json`;
        const original = JSON.stringify({ value: "before" }, null, 2);
        await writePrivateBlob(path, { value: "before" });

        const failure = await runTransaction(
          [
            {
              path,
              container: "private",
              compensable: true,
            },
          ],
          async (tx) => {
            await tx.write(path, (leaseId) =>
              writePrivateBlob(path, { value: "after" }, leaseId),
            );
            throw new Error("boom");
          },
          { reconcile: { event: "contract.reconcile", properties: { path } } },
        ).catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe("boom");
        const restored = await readBlob(getPrivateBlobClient(path));
        expect(JSON.stringify(restored, null, 2)).toBe(original);
        await getPrivateBlobClient(path).deleteIfExists();
      });

      it("emits the reconcile event and rethrows the original error when restore fails", async () => {
        const id = uid();
        const path = `contract/tx-reconcile-${id}.json`;
        await writePrivateBlob(path, { value: "before" });
        telemetry.clear();

        const failure = await runTransaction(
          [{ path, container: "private", compensable: true }],
          async (tx) => {
            await tx.write(path, (leaseId) =>
              writePrivateBlob(path, { value: "after" }, leaseId),
            );
            // Release the lease so the compensating restore itself fails.
            await getPrivateBlockBlobClient(path)
              .getBlobLeaseClient(tx.leaseId(path))
              .releaseLease();
            throw new Error("body boom");
          },
          { reconcile: { event: "contract.reconcile", properties: { path } } },
        ).catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe("body boom");
        const event = telemetry.events.find(
          (candidate) => candidate.name === "contract.reconcile",
        );
        expect(event).toBeTruthy();
        expect(event?.properties).toMatchObject({
          path,
          roundWriteError: "Error",
          rollbackError: "RestError",
        });
        await getPrivateBlobClient(path).deleteIfExists();
      });

      it("withRoundAndBriefLease leases round then brief, ensures first and rolls back", async () => {
        const roundId = randomUUID();
        const rp = roundPath(roundId);
        const bp = briefPath(roundId);
        await writePrivateBlob(rp, { status: "BriefComplete" });
        await writePrivateBlob(bp, { version: "original" });

        const events: string[] = [];
        await withRoundAndBriefLease(
          roundId,
          async (roundLease, briefLease, tx) => {
            events.push("body");
            expect(roundLease).toBeTruthy();
            expect(briefLease).toBeTruthy();
            expect(
              (await getPrivateBlockBlobClient(bp).getProperties()).leaseState,
            ).toBe("leased");
            await tx.write(bp, (leaseId) =>
              writePrivateBlob(bp, { version: "updated" }, leaseId),
            );
          },
          {
            ensureBrief: async () => {
              events.push("ensure");
            },
            compensableBrief: true,
            reconcile: {
              event: "contract.roundBriefReconcile",
              properties: { roundId },
            },
          },
        );
        expect(events).toEqual(["ensure", "body"]);
        expect(await readBlob(getPrivateBlobClient(bp))).toEqual({
          version: "updated",
        });

        const rollback = await withRoundAndBriefLease(
          roundId,
          async (_roundLease, _briefLease, tx) => {
            await tx.write(bp, (leaseId) =>
              writePrivateBlob(bp, { version: "broken" }, leaseId),
            );
            throw new Error("brief failure");
          },
          {
            compensableBrief: true,
            reconcile: {
              event: "contract.roundBriefReconcile",
              properties: { roundId },
            },
          },
        ).catch((err: unknown) => err);
        expect((rollback as Error).message).toBe("brief failure");
        expect(await readBlob(getPrivateBlobClient(bp))).toEqual({
          version: "updated",
        });
        expect(
          (await getPrivateBlockBlobClient(bp).getProperties()).leaseState,
        ).toBe("available");
        await getPrivateBlobClient(bp).deleteIfExists();
        await getPrivateBlobClient(rp).deleteIfExists();
      });

      it("translates lease conflicts to HTTP 503 when requested", async () => {
        const id = uid();
        const path = `contract/tx-http-${id}.json`;
        await writePrivateBlob(path, { value: "x" });
        const competing = getPrivateBlockBlobClient(path).getBlobLeaseClient();
        await competing.acquireLease(30);

        const translated = await runTransaction(
          [{ path, container: "private", lease: "plain" }],
          async () => "never",
          { leaseConflict: "http" },
        ).catch((err: unknown) => err);

        expect(translated).toMatchObject({
          status: 503,
          code: "LEASE_HELD",
        });
        await competing.releaseLease();
        await getPrivateBlobClient(path).deleteIfExists();
      });
    });
  });
}
