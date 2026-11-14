-- Report builder (AERA 2.0): a saved metric report can be sent on a schedule like other slices.
-- Rollback:
--   DELETE FROM "report_subscriptions" WHERE "slice_type" = 'metric_report';
--   ALTER TABLE "report_subscriptions" DROP CONSTRAINT IF EXISTS "report_subscriptions_slice_type";
--   ALTER TABLE "report_subscriptions" ADD CONSTRAINT "report_subscriptions_slice_type" CHECK ("slice_type" in ('analytics_view', 'saved_dataset', 'native_saved_view', 'call_analysis'));
ALTER TABLE "report_subscriptions" DROP CONSTRAINT IF EXISTS "report_subscriptions_slice_type";
--> statement-breakpoint
ALTER TABLE "report_subscriptions" ADD CONSTRAINT "report_subscriptions_slice_type" CHECK ("slice_type" in ('analytics_view', 'saved_dataset', 'native_saved_view', 'call_analysis', 'metric_report'));
