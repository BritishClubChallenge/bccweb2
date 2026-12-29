// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type { HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";

export class BlobShapeError extends Error {
  readonly path: string;
  readonly schemaName: string;
  readonly issues: unknown[];

  constructor(path: string, schemaName: string, issues: unknown[]) {
    super(`Blob shape invalid at ${path} (schema: ${schemaName})`);
    this.name = "BlobShapeError";
    this.path = path;
    this.schemaName = schemaName;
    this.issues = issues;
  }
}

/**
 * Extra fields carried into a thrown `HttpError`'s response body. Typed per
 * error code in `@bccweb/types` (e.g. the round-gate `slots`). The reserved
 * standard body keys can never be supplied — the type forbids them and the
 * runtime drops them — so a caller cannot spoof `error`/`code`/`requestId`/
 * `detail`.
 */
export type HttpErrorExtensions = Readonly<Record<string, unknown>> & {
  readonly error?: never;
  readonly code?: never;
  readonly requestId?: never;
  readonly detail?: never;
};

export class HttpError extends Error {
  public headers?: Record<string, string>;

  constructor(
    public status: number,
    public code: string,
    public detail?: string,
    headers?: Record<string, string>,
    public readonly extensions?: HttpErrorExtensions
  ) {
    super(detail ?? code);
    this.name = "HttpError";
    if (headers) this.headers = headers;
  }
}

/**
 * The single seam between `HttpError.status` and the raw storage
 * `RestError.statusCode`: resolve whichever numeric status a thrown value
 * carries, or `undefined` when it carries none. Read sites should call this
 * (or `isNotFound`) rather than duck-typing `statusCode`, because a missing
 * round thrown by the round record is an `HttpError` (`.status`).
 */
export function httpStatus(err: unknown): number | undefined {
  if (err instanceof HttpError) return err.status;
  if (typeof err === "object" && err !== null) {
    const statusCode = (err as { statusCode?: unknown }).statusCode;
    if (typeof statusCode === "number") return statusCode;
  }
  return undefined;
}

/** True when `err` carries an HTTP 404 status in either error shape. */
export function isNotFound(err: unknown): boolean {
  return httpStatus(err) === 404;
}

const RESERVED_ERROR_BODY_KEYS = new Set(["error", "code", "requestId", "detail"]);

export type HttpHandler = (
  req: HttpRequest,
  ctx: InvocationContext
) => Promise<HttpResponseInit>;

export function shortErrorMessage(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 409:
      return "Conflict";
    case 422:
      return "Unprocessable Entity";
    case 423:
      return "Locked";
    case 429:
      return "Too Many Requests";
    case 500:
      return "Internal Server Error";
    default:
      return "Error";
  }
}

function errorCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return "BAD_REQUEST";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 422:
      return "UNPROCESSABLE_ENTITY";
    case 423:
      return "LOCKED";
    case 429:
      return "RATE_LIMITED";
    default:
      return status >= 500 ? "INTERNAL" : "ERROR";
  }
}

export function withErrorHandler(handler: HttpHandler): HttpHandler {
  return async (req, ctx) => {
    try {
      const response = await handler(req, ctx);
      // Extensions travel only on thrown `HttpError` (below), never on a
      // returned `status >= 400` body — this branch stays as-is.
      if (response.status !== undefined && response.status >= 400) {
        const body = response.jsonBody as { code?: string; detail?: string } | undefined;
        return {
          status: response.status,
          jsonBody: {
            error: shortErrorMessage(response.status),
            code: body?.code ?? errorCodeForStatus(response.status),
            requestId: ctx.invocationId,
            ...(body?.detail ? { detail: body.detail } : {}),
          },
        };
      }
      return response;
    } catch (err) {
      if (err instanceof BlobShapeError) {
        ctx.error(err.message, err.issues);
        return {
          status: 500,
          jsonBody: {
            error: "DATA_SHAPE_INVALID",
            path: err.path,
            schema: err.schemaName,
          },
        };
      }

      if (err instanceof HttpError) {
        const extra = Object.fromEntries(
          Object.entries(err.extensions ?? {}).filter(
            ([key]) => !RESERVED_ERROR_BODY_KEYS.has(key)
          )
        );
        return {
          status: err.status,
          ...(err.headers ? { headers: err.headers } : {}),
          jsonBody: {
            ...extra,
            error: shortErrorMessage(err.status),
            code: err.code,
            requestId: ctx.invocationId,
            ...(err.detail ? { detail: err.detail } : {}),
          },
        };
      }

      ctx.error(err instanceof Error ? err.stack ?? err.message : err);
      return {
        status: 500,
        jsonBody: {
          error: "Internal server error",
          code: "INTERNAL",
          requestId: ctx.invocationId,
        },
      };
    }
  };
}
