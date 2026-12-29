// SPDX-FileCopyrightText: 2026 British Club Challenge authors
// SPDX-License-Identifier: MPL-2.0
import type { BriefPdfStatus, RoundBrief, RoundStatus } from "@bccweb/types";
import { ConfigSchema } from "@bccweb/schemas";

import {
  getPrivateBlobClient,
  getPrivateBlockBlobClient,
} from "./blob.js";
import { readJson } from "./blobJson.js";
import {
  briefHtmlBody,
  briefPlainText,
  sendEmail,
} from "./email.js";
import { mutateRound, mutateRoundRenewing } from "./roundRecord.js";
import { briefPdfPath } from "./roundPaths.js";
import { getTelemetryClient } from "./telemetry.js";

const MAX_PDF_ERROR_LENGTH = 200;
const REDACTED_ERROR_TEXT = "Brief PDF generation failed";
const SAFE_PDF_ERROR_CODE = /^[A-Za-z0-9_-]+$/;

interface CommitBriefPdfReadyOptions {
  expectAttemptId: string;
  siteName: string;
  date: string;
}

export interface SetBriefPdfStatusOptions {
  error?: string;
  expectAttemptId?: string;
  fromStatuses?: BriefPdfStatus[];
  newAttemptId?: string;
  requireRoundStatuses?: RoundStatus[];
}

export async function commitBriefPdfReady(
  roundId: string,
  pdfBuffer: Buffer,
  opts: CommitBriefPdfReadyOptions,
): Promise<{ committed: boolean }> {
  const pdfPath = briefPdfPath(roundId);

  const mutation = await mutateRoundRenewing(
    roundId,
    async (round) => {
      if (round.brief?.pdfAttemptId !== opts.expectAttemptId || round.brief?.pdfStatus === "ready") {
        return { committed: false };
      }

      const pdfBlobClient = getPrivateBlockBlobClient(pdfPath);
      await pdfBlobClient.upload(pdfBuffer, pdfBuffer.length, {
        blobHTTPHeaders: { blobContentType: "application/pdf" },
        metadata: { sitename: opts.siteName, date: opts.date },
      });

      round.brief = {
        ...round.brief,
        pdfStatus: "ready",
        pdfUpdatedAt: new Date().toISOString(),
      };
      return { committed: true };
    },
    { commit: (result) => result.committed },
  );
  return mutation.result;
}

export async function sendBriefIfConfigured(
  brief: RoundBrief,
  pdfBuffer: Buffer | null,
): Promise<void> {
  let recipients: string[] = [];
  try {
    const config = await readJson(
      getPrivateBlobClient("config.json"),
      ConfigSchema,
      "config.json",
    );
    recipients = config.roundBriefRecipients;
  } catch (_err: unknown) {
    getTelemetryClient()?.trackEvent({
      name: "brief.email.suppressed",
      properties: {
        reason: "config-read-failed",
        roundId: brief.roundId,
      },
    });
    return;
  }
  if (recipients.length === 0) return;

  const dateDisplay = new Date(brief.date + "T00:00:00Z").toLocaleDateString(
    "en-GB",
    { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" },
  );

  await sendEmail({
    to: recipients,
    subject: `BCC Round Brief — ${brief.siteName} — ${dateDisplay}`,
    html: briefHtmlBody(brief.siteName, dateDisplay),
    text: briefPlainText(brief.siteName, dateDisplay),
    attachments: pdfBuffer
      ? [
          {
            name: `BCC-Brief-${brief.siteName.replace(/\s+/g, "-")}-${brief.date}.pdf`,
            contentType: "application/pdf",
            data: pdfBuffer,
          },
        ]
      : undefined,
  });
}

export async function setBriefPdfStatus(
  roundId: string,
  toStatus: BriefPdfStatus,
  opts: SetBriefPdfStatusOptions = {},
): Promise<{ updated: boolean; previousStatus?: BriefPdfStatus }> {
  const mutation = await mutateRound(
    roundId,
    // eslint-disable-next-line @typescript-eslint/require-await -- the step contract is Promise-returning, but the brief status transition is synchronous in memory.
    async (round) => {
      const previousStatus = round.brief?.pdfStatus;

      if (opts.newAttemptId !== undefined) {
        if (
          opts.requireRoundStatuses !== undefined &&
          !opts.requireRoundStatuses.includes(round.status)
        ) {
          return statusResult(false, previousStatus);
        }

        round.brief = {
          ...round.brief,
          pdfAttemptId: opts.newAttemptId,
          pdfStatus: toStatus,
          pdfUpdatedAt: new Date().toISOString(),
        };
        delete round.brief.pdfError;
        return statusResult(true, previousStatus);
      }

      if (opts.expectAttemptId !== undefined && opts.expectAttemptId !== round.brief?.pdfAttemptId) {
        return statusResult(false, previousStatus);
      }

      if (
        opts.fromStatuses !== undefined &&
        (previousStatus === undefined || !opts.fromStatuses.includes(previousStatus))
      ) {
        return statusResult(false, previousStatus);
      }

      round.brief = {
        ...round.brief,
        pdfStatus: toStatus,
        pdfUpdatedAt: new Date().toISOString(),
      };
      const pdfError = sanitizePdfError(opts.error);
      if (pdfError === undefined) {
        delete round.brief.pdfError;
      } else {
        round.brief.pdfError = pdfError;
      }
      return statusResult(true, previousStatus);
    },
    { commit: (result) => result.updated },
  );
  return mutation.result;
}

function statusResult(
  updated: boolean,
  previousStatus: BriefPdfStatus | undefined,
): { updated: boolean; previousStatus?: BriefPdfStatus } {
  return previousStatus === undefined ? { updated } : { updated, previousStatus };
}

function sanitizePdfError(error: string | undefined): string | undefined {
  if (error === undefined) return undefined;
  if (error.length <= MAX_PDF_ERROR_LENGTH && SAFE_PDF_ERROR_CODE.test(error)) return error;
  return REDACTED_ERROR_TEXT;
}
