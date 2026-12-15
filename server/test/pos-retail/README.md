# POS release checks

Run the database checks on an isolated development machine. Install server and client dependencies, generate Prisma Client and build the server. The runner needs PostgreSQL binaries on PATH, a non-root account and port 57471 free. It creates a disposable database on loopback, runs migrations and removes its own temporary data on exit. Shopify, Redis, messaging and loyalty use test doubles.

From the server directory run the following commands.

```sh
bash test/pos-retail/posqa-release.sh
POS_VOLUME=1000 bash test/pos-retail/posqa-release.sh
```

The volume case uses ten workers and a fresh workspace per sale. It measures service execution for a quote and checkout. It verifies each workspace's invoice, order and remaining stock directly in PostgreSQL. The timing excludes workspace setup. Repeat on a staging database sized like production before making a capacity commitment.

For the browser check, build the client, install Playwright and Chromium in the test environment and run the following from the client directory. Set CHROMIUM_PATH if the executable is outside Playwright's default directory. This check intercepts requests and serves the built SPA with synthetic data. It exercises item hold, reload, resume, GST quote and payment on phone and desktop.

```sh
node ../server/test/pos-retail/checkout-smoke.cjs
```

## Rollout

1. Review the additive migration and index build time against a staging copy. Apply the migration before starting the new server and release the till UI after the API. Drain older API instances before enabling new tills. Keep the migrated columns if rolling back binaries.
2. Check the seller's GST registrations, composition status, catalogue tax setting and HSN mappings. The per-piece rule applies to taxable POS apparel lines in chapters 61 and 62 with configured 5 or 18 percent rates. The comparison uses the discounted line price. Inclusive prices with no consistent slab are refused for review. Confirm actual goods with the retailer's tax adviser.
3. Run a consenting sandbox sale and cancellation. Confirm a single credit note against the issued invoice, a refund entry for the collected amount and one restock. Staff must return the funds separately for a manual bill. Reconcile any historical paid orders with missing entries before rollout. This migration does not invent historical payments.
4. On a Shopify development store verify the mapped location, the supported inventory API version and inventory write access. Simulate an online sale of the last unit, a rejected update and a lost acknowledgement. A conflict must leave the order pending for investigation. The retry sweep stops at 20 hours. Reconcile remaining pending bills against Shopify. Clear outstanding stock jobs before reverting to an older worker.
5. Reconcile counter receipts, recorded refunds, UPI statements, till cash, invoices and stock at one store before expanding. The terminal requires connectivity. Held items expire after 12 hours in the same tab and exclude payments, buyer details and notes. Verify both receipt widths on hardware.

## Scope

The app records UPI confirmation manually. It does not verify bank settlement. The cancellation flow covers whole bills. Item-specific partial returns, size exchanges, online-to-store returns, cash-drawer shift sign-off and fully offline checkout remain separate work.
