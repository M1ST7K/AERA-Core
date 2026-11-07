#!/bin/sh
set -eu
# Diagnostic only. No raw secret or provider response body is ever printed.
export AERA_DIAG_WORKSPACE_ID="ws_8eb86c5e-345f-4d3a-95b3-50b4176a73c5"
export AERA_DIAG_CONNECTION_ID="conn_7dfabd30-98c3-452f-bf4c-66f5d4af8a37"
export AERA_DIAG_COUNTER_ID="113697362"
docker exec aera-production-db-1 psql -qAt -F '|' -U aera -d aera \
  -c "SELECT iv, auth_tag, ciphertext FROM connector_credentials WHERE connection_id = '$AERA_DIAG_CONNECTION_ID' AND workspace_id = '$AERA_DIAG_WORKSPACE_ID';" |
docker exec -i \
  -e AERA_DIAG_WORKSPACE_ID \
  -e AERA_DIAG_CONNECTION_ID \
  -e AERA_DIAG_COUNTER_ID \
  aera-production-api-1 node --input-type=module -e "$(cat scripts/diagnose-yandex-metrica.mjs)"
