// Step 12: the shape of one order-import queue message, and how an import is
// cut into messages. Pure (no Workers imports).
//
// Every message carries the step 7 TENANT ENVELOPE (orgId, userId, requestId),
// built from the verified token of the person who called bulk_import_orders.
// The consumer never trusts it as proof of authority: it re-checks the user's
// CURRENT membership and role in D1 before writing (consumer.ts).
import { z } from "zod";
import { TenantEnvelopeSchema } from "../tenant";
import { MAX_IMPORT_ROWS } from "./csv";

export const ROWS_PER_MESSAGE = 50;
/** Messages per sendBatch call. 10 x 50 rows x <=200 chars stays far below the 256 KB batch limit. */
export const MESSAGES_PER_SEND = 10;
/** Bumped if the message shape ever changes, so an old message is recognised, not misread. */
export const MESSAGE_VERSION = 1;

export const ImportMessageSchema = z.strictObject({
  v: z.literal(MESSAGE_VERSION),
  envelope: TenantEnvelopeSchema,
  importId: z.uuid(),
  batch: z.int().min(0).max(Math.ceil(MAX_IMPORT_ROWS / ROWS_PER_MESSAGE) - 1),
  rows: z
    .array(z.strictObject({ n: z.int().min(1).max(MAX_IMPORT_ROWS), f: z.array(z.string().max(200)).max(20) }))
    .min(1)
    .max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessageSchema>;

/** Reads a message body; null when it is not a message this server built. */
export function readImportMessage(body: unknown): ImportMessage | null {
  const parsed = ImportMessageSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** Cuts the rows into messages of exactly ROWS_PER_MESSAGE rows (the last one may be shorter). */
export function buildImportMessages(
  envelope: ImportMessage["envelope"],
  importId: string,
  rows: ImportMessage["rows"],
): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let start = 0; start < rows.length; start += ROWS_PER_MESSAGE) {
    messages.push({ v: MESSAGE_VERSION, envelope, importId, batch: messages.length, rows: rows.slice(start, start + ROWS_PER_MESSAGE) });
  }
  return messages;
}

/** Groups messages for sendBatch calls. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The deterministic order id of one imported row: the same row always gets the same id. */
export function importedOrderId(importId: string, rowNumber: number): string {
  return `IMP-${importId.replace(/-/g, "").toUpperCase()}-${String(rowNumber).padStart(4, "0")}`;
}
