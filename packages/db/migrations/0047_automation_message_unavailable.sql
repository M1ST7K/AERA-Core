-- send_message never had a delivery channel, so pending message rows can never be delivered.
-- Mark them failed with an explicit attempt instead of leaving them queued. Steps and runs are
-- updated only for runs that already finished; a waiting run keeps going past the step.
-- Reversible: the appended attempt has outcome 'channel_unavailable'.
UPDATE "automation_outbox"
SET "status" = 'failed',
    "attempts" = "attempts" || jsonb_build_array(jsonb_build_object(
      'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'outcome', 'channel_unavailable',
      'statusCode', NULL,
      'error', 'MESSAGE_CHANNEL_UNAVAILABLE')),
    "updated_at" = now()
WHERE "kind" = 'message' AND "status" IN ('pending', 'retrying');
--> statement-breakpoint
UPDATE "automation_run_steps" AS s
SET "status" = 'failed', "failure_reason" = 'MESSAGE_CHANNEL_UNAVAILABLE'
FROM "automation_runs" AS r
WHERE r."id" = s."run_id"
  AND r."status" <> 'waiting'
  AND s."action_type" = 'send_message'
  AND s."status" = 'outbox_pending';
--> statement-breakpoint
UPDATE "automation_runs" AS r
SET "status" = 'failed', "failure_reason" = 'MESSAGE_CHANNEL_UNAVAILABLE'
WHERE r."status" = 'succeeded'
  AND EXISTS (
    SELECT 1 FROM "automation_run_steps" AS s
    WHERE s."run_id" = r."id"
      AND s."action_type" = 'send_message'
      AND s."failure_reason" = 'MESSAGE_CHANNEL_UNAVAILABLE'
  );
