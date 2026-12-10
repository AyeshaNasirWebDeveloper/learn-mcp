// Step 12: input and output shapes of bulk_import_orders and get_import_status.
// One Zod schema each gives the TypeScript type, the runtime check and the
// JSON Schema the client shows the model.
import { confirmationTokenField } from "../confirmations";
import { z } from "zod";
import { IMPORT_COLUMNS, MAX_CSV_CHARS, MAX_IMPORT_ROWS } from "./csv";
import { IMPORT_STATUSES } from "./store";

export const MAX_FAILURES_SHOWN = 20;

export const bulkImportInputSchema = z.strictObject({
  csv: z
    .string()
    .min(1)
    .max(MAX_CSV_CHARS)
    .describe(
      `The orders as CSV text. First row exactly: ${IMPORT_COLUMNS.join(",")}. Then one order per row, for example 2024-03-14,105,131,4 (date YYYY-MM-DD, customer id, product id, quantity). At most ${MAX_IMPORT_ROWS} rows and ${MAX_CSV_CHARS} characters.`,
    ),
  // Step 20: the two-call fallback of the cost confirmation (large imports only).
  confirmation_token: confirmationTokenField,
});

const statusSchema = z.enum(IMPORT_STATUSES);

export const bulkImportOutputSchema = z.object({
  import_id: z.uuid(),
  status: statusSchema,
  total_rows: z.int(),
  batches: z.int(),
  queued_batches: z.int(),
  /** Rows of batches that could not be put on the queue (already recorded as failed). */
  unqueued_rows: z.int(),
});

export const importStatusInputSchema = z.object({
  import_id: z.uuid().describe("The import_id that bulk_import_orders returned."),
});

export const importStatusOutputSchema = z.object({
  import_id: z.uuid(),
  status: statusSchema,
  finished: z.boolean(),
  total_rows: z.int(),
  processed_rows: z.int(),
  succeeded_rows: z.int(),
  failed_rows: z.int(),
  refused_rows: z.int(),
  stop_reason: z.string().nullable(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
  /** The first failed or refused rows (row 1 = the first row after the header). */
  failures: z.array(z.object({ row: z.int(), outcome: z.enum(["failed", "refused"]), reason: z.string() })),
  /** True when there are more failed rows than listed. */
  more_failures: z.boolean(),
});
