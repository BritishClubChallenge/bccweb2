// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import { describe, expect, test, vi } from "vitest";
import type { HttpRequest, InvocationContext } from "@azure/functions";
import {
  BlobShapeError,
  HttpError,
  httpStatus,
  isNotFound,
  shortErrorMessage,
  withErrorHandler,
} from "../http.js";

function makeCtx(): InvocationContext {
  return {
    invocationId: "req-123",
    functionName: "testFn",
    extraInputs: { get: vi.fn(), set: vi.fn() },
    extraOutputs: { set: vi.fn() } as never,
    log: vi.fn(),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    options: {} as never,
  };
}

function makeReq(): HttpRequest {
  return {
    headers: new Headers(),
    params: {},
    query: new URLSearchParams(),
    method: "GET",
    url: "http://localhost",
    json: vi.fn(),
    text: vi.fn(),
  } as never;
}

describe("shortErrorMessage", () => {
  test("maps known statuses and defaults to Error", () => {
    expect(shortErrorMessage(400)).toBe("Bad Request");
    expect(shortErrorMessage(401)).toBe("Unauthorized");
    expect(shortErrorMessage(403)).toBe("Forbidden");
    expect(shortErrorMessage(404)).toBe("Not Found");
    expect(shortErrorMessage(409)).toBe("Conflict");
    expect(shortErrorMessage(422)).toBe("Unprocessable Entity");
    expect(shortErrorMessage(423)).toBe("Locked");
    expect(shortErrorMessage(429)).toBe("Too Many Requests");
    expect(shortErrorMessage(500)).toBe("Internal Server Error");
    expect(shortErrorMessage(418)).toBe("Error");
  });
});

describe("withErrorHandler", () => {
  test("HttpError(400, MISSING_X, x required) -> body shape", async () => {
    const handler = withErrorHandler(async () => {
      throw new HttpError(400, "MISSING_X", "x required");
    });

    const res = await handler(makeReq(), makeCtx());
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({
      error: "Bad Request",
      code: "MISSING_X",
      requestId: "req-123",
      detail: "x required",
    });
  });

  test("HttpError(429, RATE_LIMITED, ...) preserves status", async () => {
    const handler = withErrorHandler(async () => {
      throw new HttpError(429, "RATE_LIMITED", "slow down");
    });

    const res = await handler(makeReq(), makeCtx());
    expect(res.status).toBe(429);
    expect((res.jsonBody as { code: string }).code).toBe("RATE_LIMITED");
  });

  test("unhandled throw -> 500 body and ctx.error called", async () => {
    const ctx = makeCtx();
    const handler = withErrorHandler(async () => {
      throw new Error("boom");
    });

    const res = await handler(makeReq(), ctx);
    expect(res.status).toBe(500);
    expect(res.jsonBody).toEqual({
      error: "Internal server error",
      code: "INTERNAL",
      requestId: "req-123",
    });
    expect(ctx.error).toHaveBeenCalledTimes(1);
  });

  test("BlobShapeError -> 500 DATA_SHAPE_INVALID body and ctx.error called with issues", async () => {
    const ctx = makeCtx();
    const issues = [{ path: ["x"], message: "y" }];
    const handler = withErrorHandler(async () => {
      throw new BlobShapeError("foo/bar.json", "FooSchema", issues);
    });

    const res = await handler(makeReq(), ctx);
    expect(res.status).toBe(500);
    expect(res.jsonBody).toEqual({
      error: "DATA_SHAPE_INVALID",
      path: "foo/bar.json",
      schema: "FooSchema",
    });
    expect(res.jsonBody).not.toHaveProperty("issues");
    expect(ctx.error).toHaveBeenCalledTimes(1);
    expect(ctx.error).toHaveBeenCalledWith("Blob shape invalid at foo/bar.json (schema: FooSchema)", issues);
  });

  test("HttpError extensions are spread into the body", async () => {
    const handler = withErrorHandler(async () => {
      throw new HttpError(409, "X", "d", undefined, { slots: [{ a: 1 }] });
    });

    const res = await handler(makeReq(), makeCtx());
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "X",
      requestId: "req-123",
      detail: "d",
      slots: [{ a: 1 }],
    });
  });

  test("reserved extension keys are dropped and cannot resurrect detail", async () => {
    const handler = withErrorHandler(async () => {
      throw new HttpError(409, "X", undefined, undefined, {
        code: "EVIL",
        error: "E",
        requestId: "R",
        detail: "leak",
        extra: 1,
      } as never);
    });

    const res = await handler(makeReq(), makeCtx());
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "X",
      requestId: "req-123",
      extra: 1,
    });
    expect(res.jsonBody).not.toHaveProperty("detail");
  });

  test("headers still apply when extensions are passed", async () => {
    const handler = withErrorHandler(async () => {
      throw new HttpError(409, "X", "d", { "x-test": "1" }, { extra: 1 });
    });

    const res = await handler(makeReq(), makeCtx());
    expect(res.headers).toEqual({ "x-test": "1" });
    expect(res.jsonBody).toEqual({
      error: "Conflict",
      code: "X",
      requestId: "req-123",
      detail: "d",
      extra: 1,
    });
  });
});

describe("httpStatus / isNotFound", () => {
  test("reads HttpError.status", () => {
    expect(httpStatus(new HttpError(404, "NOT_FOUND", "Round not found"))).toBe(404);
    expect(isNotFound(new HttpError(404, "NOT_FOUND", "Round not found"))).toBe(true);
    expect(httpStatus(new HttpError(503, "INTERNAL"))).toBe(503);
    expect(isNotFound(new HttpError(409, "CONFLICT"))).toBe(false);
  });

  test("reads a raw storage statusCode", () => {
    expect(httpStatus({ statusCode: 404 })).toBe(404);
    expect(isNotFound({ statusCode: 404 })).toBe(true);
    expect(httpStatus({ statusCode: 412 })).toBe(412);
    expect(isNotFound({ statusCode: 503 })).toBe(false);
  });

  test("returns undefined / false for anything without a numeric status", () => {
    expect(httpStatus(null)).toBeUndefined();
    expect(httpStatus(undefined)).toBeUndefined();
    expect(httpStatus("404")).toBeUndefined();
    expect(httpStatus({ statusCode: "404" })).toBeUndefined();
    expect(httpStatus(new Error("boom"))).toBeUndefined();
    expect(isNotFound(new Error("boom"))).toBe(false);
    expect(isNotFound(null)).toBe(false);
  });
});
