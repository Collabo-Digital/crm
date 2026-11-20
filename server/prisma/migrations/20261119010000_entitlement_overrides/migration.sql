-- Plan entitlements: one workspace's exceptions to what its plan allows
-- (see src/billing/entitlements.ts). Null for almost every workspace.
-- Shape: { "features": { "<key>": true|false }, "limits": { "<key>": number|null } }

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN "entitlement_overrides" JSONB;
