# Direct Tilda Forms → AERA webhook

This connector uses Tilda's built-in Site Settings → Forms → Webhook receiver. There is no paid
intermediary and no Tilda Marketplace integration required.

1. In AERA Sources → All systems, select **Tilda** and create an endpoint. Save the HTTPS
   URL and the one-time secret securely.
2. In Tilda Site Settings → Forms → Webhook, paste the URL. Under API key select
   **HEADER**, name **X-AERA-Token**, value the secret shown by AERA. Disable sending cookies.
3. Attach the Webhook service to the desired form blocks, publish pages, and submit a real form.
4. AERA keeps the source at action_required until a real accepted normalized event arrives.
   Tilda's automatic POST test=test handshake alone is never proof of working ingestion.

Tilda sends URL-encoded form fields by default and may send JSON when its option is enabled.
AERA accepts either format with the correct token. Tilda's tranid is the deduplication key
for leads and payment.orderid for order submissions. A form submission does **not** prove
payment occurred; no payment record is created. Order monetary value is recorded only when
a valid currency is explicitly sent. Personal contact fields and cookies are excluded.
Duplicate webhook retries do not create duplicate records.

Security: URL must remain HTTPS. The secret is accepted via request header, not as a URL
query parameter. Revoke/disconnect in AERA if compromised. The server never authenticates
the Tilda account identity itself; configured header secret establishes the sender's
possession of the connection, not a provider-certified account. Do not mark this connection
fully validated before real events and owner acceptance.

Official reference: https://help-ru.tilda.cc/forms/webhook
