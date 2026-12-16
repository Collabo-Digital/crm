# Plans and usage billing

Collabo's own subscription: a monthly plan, plus a fee for usage over the
plan's allowances, billed after each month ends. Merchants pay Meta's WhatsApp
message charges to Meta directly; Collabo adds nothing to Meta's prices.

## Plans

| | Basic | Growth | Enterprise |
|---|---|---|---|
| Price a month | ₹5,000 / $59 | ₹15,000 / $179 | Per contract ("Talk to us") |
| Outbound WhatsApp messages | 2,000 included each month | 2,000 included each month | Per contract |
| Team members | 5, then ₹1,000 / $12 a month each | 10, then ₹800 / $10 a month each | Unlimited |
| WhatsApp calling | 1,000 minutes, then ₹0.35 / $0.004 a minute | 2,000 minutes, then ₹0.25 / $0.003 a minute | 4,000+ minutes |
| Messenger | Included | Included | Included |

Every plan has every feature. Rupee prices and rupee usage bills carry 18% GST;
dollar bills carry none, as they are for customers outside India (confirm the
treatment with your accountant).

`server/src/billing/pricing.ts` is the only copy of these numbers. The app shows
them from `GET /billing/plans`, and usage billing charges from the same table.
To change a plan's own price, also create a new Razorpay plan (below): a
subscription is charged what its Razorpay plan says. The stored plan ids are
`BASIC`, `GROWTH` and `ADVANCE` (Enterprise).

## What is counted

- **Messages** count outbound WhatsApp sends with a successful sent, delivered,
  read or played status in the calendar month (UTC). Imports and failures are
  excluded. Message 2,001 continues normally. Collabo charges no messaging
  overage. Meta bills the merchant directly for applicable messages at any volume.
  Legacy conversation counters and past invoice lines remain historical records.
- **Calling minutes**: each answered WhatsApp call's talk time, rounded up to
  the minute, in the month the call ended.
- **Team members**: active owners, admins, managers and agents when the bill is
  made. Viewers, vendors and influencers are free.
Owners and admins see the month so far in **Settings → Billing & Plan**, with
the plans in rupees or dollars and their past usage bills.

## How usage is billed

Every `BILLING_USAGE_POLL_SECONDS` (an hour by default) the server looks for
organizations with an active Razorpay subscription on Basic or Growth and no
bill yet for last month. For each one it:

1. Fetches the subscription from Razorpay. It must be active and on one of the
   plans in `RAZORPAY_PLAN_*`. A subscription on any other plan, such as the
   earlier ₹999 / ₹4,999 / ₹9,999 ones, is never charged usage (bill `SKIPPED`).
2. Prices last month's usage and saves it on the bill, so a retry charges the
   same amount. Under ₹1 or $1 is not charged (`NOTHING_DUE`).
3. Charges it:
   - **Card subscription**: one add-on, "Collabo usage, October 2026", on the
     subscription's next invoice (`ADDED`). Razorpay accepts add-ons only on
     subscriptions paid by card.
   - **UPI or e-mandate subscription**: a Razorpay payment link, which Razorpay
     emails (and texts, with a phone number) to the subscriber with reminders
     (`LINK_SENT`). Razorpay's `payment_link.paid` webhook, or the next hourly
     check, marks it `PAID`.

There is one bill per organization and month. A failed attempt is retried up to
three times; a retry first looks for an add-on or link the earlier attempt may
have made, so a timeout never charges twice. After three failures the bill
stays `FAILED`, and the server log says why ("Usage bill for … failed").
Enterprise is invoiced by its contract and gets no usage bill.

## Razorpay setup (Collabo's own account)

New self-service workspaces created with the paid-v1 policy are private drafts.
Owners choose a monthly plan after store and business details. They see the full
recurring amount with GST and must consent before opening Razorpay. A created
link, authorisation, browser return or partial setup cannot activate the workspace.
The server requires a confirmed paid cycle and completed setup. After activation
the owner can recover a lapsed subscription in the billing view. Unmarked
workspaces keep their existing access. No historical invoices are recalculated.
Setup remains optional. The old pre-workspace checkout no longer creates
subscriptions. Existing purchases and pending-status lookups are retained.

1. Apply the Prisma migration before upgrading the API. Leave
   `SUBSCRIPTION_CHECKOUT=off` initially. This stops new starts and keeps
   webhook processing and reconciliation working for prior checkouts.
2. In an isolated staging environment with a separate database, set the test
   `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and a separate random
   `RAZORPAY_WEBHOOK_SECRET` through the server secret store. Use approved
   monthly INR plans in that mode. `RAZORPAY_PLAN_BASIC_INR` must charge
   ₹5,900 and `RAZORPAY_PLAN_GROWTH_INR` ₹17,700. Both include 18% GST.
   Do not apply additional tax at checkout. USD and Enterprise remain
   information-only in this flow. Keep `RAZORPAY_API_BASE` unset.
3. Register a dedicated signed webhook on the corresponding API host at
   `/api/v1/webhooks/razorpay`. Subscribe to subscription lifecycle events
   (authenticated, activated, charged, pending, halted, paused, resumed,
   cancelled and completed), `invoice.paid`, `payment_link.paid`, `refund.processed`
   and `payment.refunded`. Use
   the identical webhook secret. Never reuse a merchant's integration secret.
4. Set `SUBSCRIPTION_CHECKOUT=test` on staging. Check both prices, dismiss
   and resume, duplicate clicks, payment confirmation, renewal failure,
   cancellation and webhook retries. A workspace is marked active only after
   Razorpay reports an active subscription with a paid cycle. Checkout
   expires in 24 hours. Monthly plans allow up to 120 billing cycles.
   Extra usage starts with the first full calendar month after payment.
5. After website approval, repeat with live credentials, live plans and a
   separate production webhook. Confirm `RAZORPAY_APPROVED_HOST=app.collabo.store` and set `SUBSCRIPTION_CHECKOUT=auto` only after
   verification. Never point the live database at test credentials or
   replace credentials used for existing subscriptions. Disable new checkout
   via `off` if needed. This does not cancel existing mandates.

Indian card and UPI mandates need the customer to approve each recurring charge
above a limit (₹15,000 for most businesses), so a Growth renewal with GST may
need the subscriber's approval each month. Check with Razorpay.

## Local testing

`messaging-e2e/localinfra/verify-m21.mjs` runs against `razorpay-mock.mjs`,
which plays both a merchant's Razorpay account and Collabo's (subscriptions,
add-ons and payment links), with the local test keys in `local-m3.env` and
`BILLING_USAGE_POLL_SECONDS=2`.

## Subscription collections

In Settings → Billing, verified owners can request a plan while checkout
is off. Requests never start a charge or grant access. Once checkout opens,
the owner must agree to the price and complete Razorpay authorisation.

Super Admin → Users → Collections requires an active verified admin with
an email in SUPER_ADMIN_EMAILS. Impersonation is blocked. Marking a request
contacted or closed only records follow-up. Verify queued subscriptions in
Needs attention. Reconciliation reads Razorpay and never retries a charge.

The job matches paid INR invoices to captured payments and records one
entry per payment and invoice. It retries incomplete reads with backoff.
Only live workspace contracts appear in the totals. The monthly figure is
gross captures by paid date in India. The lifetime figure subtracts refunds.
Compare settlement, fees and separate usage links directly in Razorpay.
The page CSV estimates GST for review. It cannot replace a tax invoice,
credit note or return. Confirm the app hostname with Razorpay before launch.

## Internal Razorpay tests and promotion

Verified, allowlisted superadmins can open Test checkout in Collections.
Use the platform merchant's two Test Mode plan IDs and a dedicated test key.
The API verifies both prices before storing the test configuration once,
encrypted with AES-GCM and a key derived from the server's encryption key.
Use synthetic buyer details. Each operator can resume one open simulation
per plan. The worker checks Razorpay and stops paid test subscriptions.
Test history is separate from tenant access, invoicing and the live ledger.
Keep the encryption key stable. Before replacing a connected test credential,
finish pending tests, revoke the old key and remove the singleton sandbox
configuration on the server. Leave history intact.

Dashboard mode is a dashboard preference. It cannot convert a test agreement.
After KYC and approval of app.collabo.store, provision the new merchant's
live keys, dedicated verified webhook and both live monthly plan IDs in the
API host secret store. Confirm the webhook works before setting
`RAZORPAY_APPROVED_HOST=app.collabo.store` and `SUBSCRIPTION_CHECKOUT=auto`
in the same rollout. Restart the API with the new environment. No code build
is required. The host setting records operator confirmation. The readiness
screen checks the presence of the webhook secret, not delivery.

On production, auto mode (or an omitted mode with explicit host confirmation)
checks the live credentials against both plans. Checkout appears only when
both match. A failed check is retried when the one-minute cache expires.
`SUBSCRIPTION_CHECKOUT=off` always stops new starts. Existing subscriber
reconciliation continues. Nobody is enrolled from a test run or a request.
