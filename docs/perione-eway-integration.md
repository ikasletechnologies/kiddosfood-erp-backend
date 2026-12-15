# Perione E-Way Bill integration

The ERP generates e-way bills through Perione's API v1.03. Fynamics remains available with `EWAY_BILL_PROVIDER=FYNAMICS`.

## Flow

1. Sales > E-Way Bills: create a draft from an invoice or delivery challan. "Generate E-Way Bill" saves it, checks it and sends it.
2. The official number, date and validity are stored on the record (status Active).
3. If the service rejects the draft, it becomes Failed and shows the reason. Correct it and try again.
4. If the reply is lost (timeout, server error), it becomes Checking. "Check Status" looks the document up on the portal. It is never resent automatically. When the portal has no bill after 5 minutes, the draft is released for another try.
5. Update Vehicle, Extend Validity and Cancel are sent to the portal first and saved only after it confirms. "Check Status" on an active bill copies the portal's validity and cancelled state.

## Setup

Set the `PERIONE_*` variables from `.env.example` in the backend `.env`, then restart the backend with `--update-env`. No database migration is needed.

| | Sandbox | Production |
|---|---|---|
| `PERIONE_ENV` | `sandbox` | `production` |
| Host | staging.perione.in | api.perione.in |
| Client ID / Secret | Perione > Credentials > Sandbox | Perione > Credentials > Production |
| `PERIONE_GSTIN` | Perione's test GSTIN for your state | Your GSTIN |
| API username / password | Listed with the test GSTIN | Created on the e-way bill portal: Registration > For GSP |

In the sandbox the test GSTIN replaces your own in what is sent; the saved draft keeps the real one. Customer GSTINs are sent as entered, and the sandbox may not know them, so test with an unregistered (URP) customer first. Sandbox bills are marked TEST and can be deleted, so the same invoice can be generated for real later.

## API contract

From the OpenAPI definition in https://perione.in/apis/ewaybill.html: `email` in the query; `ip_address`, `client_id`, `client_secret` and `gstin` in the headers; plain JSON bodies. `GET authenticate` also takes the API username and password in the query, so request URLs must never be logged. No token is passed back.

Perione does not publish its responses. Checked against the sandbox on 15 Dec 2026: generate, duplicate rejection, lookup by document, details, vehicle update and cancel. Validity extension is not checked: it is only allowed around expiry. Replies are `{ status_cd: "1", data: {...} }`, or `{ status_cd: "0", error: { errorCodes: { errorCodes: "283,216," } } }`. An unexpected reply leaves the bill in Checking and logs the field names only (`[E-Way Bill] Unexpected ... reply`).

Lookup by document also returns cancelled bills without a status, so the client checks the bill's details before accepting it.

The service requires HSN codes of at least 6 digits for taxpayers with turnover of 5 crore and above (code 283).

One taxpayer GSTIN is supported. Drafts for a branch with another GSTIN are refused.
