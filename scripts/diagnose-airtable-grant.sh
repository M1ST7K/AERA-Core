#!/bin/bash
set -euo pipefail
# Read only: one active Airtable grant. Encrypted credential bytes remain inside VPS pipes.
docker exec aera-production-db-1 psql -qAt -F '|' -U aera -d aera \
  -c "SELECT c.workspace_id, c.id, v.iv, v.auth_tag, v.ciphertext FROM connections c JOIN connector_credentials v ON v.connection_id = c.id AND v.workspace_id = c.workspace_id WHERE c.config ->> 'template' = 'airtable' AND c.status <> 'disconnected' ORDER BY c.created_at DESC LIMIT 1;" |
docker exec -i aera-production-api-1 node --input-type=module -e "$(cat scripts/diagnose-airtable-grant.mjs)"
