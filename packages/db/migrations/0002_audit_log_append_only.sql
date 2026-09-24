-- Blueprint §89: the audit log is immutable; mapping versions are append-only.
-- Deletes are only allowed during an explicit tenant purge (SET LOCAL aera.tenant_purge = 'on').
CREATE OR REPLACE FUNCTION aera_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('aera.tenant_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION aera_append_only();
--> statement-breakpoint
CREATE TRIGGER mapping_profiles_append_only
  BEFORE UPDATE OR DELETE ON "mapping_profiles"
  FOR EACH ROW EXECUTE FUNCTION aera_append_only();
