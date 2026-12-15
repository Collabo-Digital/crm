-- Run as the owner of the CRM tables with a NEW empty login named
-- collabo_report already provisioned. No secrets, migrations or writes to CRM rows.
BEGIN;
CREATE SCHEMA collabo_reporting;
REVOKE ALL ON SCHEMA collabo_reporting FROM PUBLIC;
CREATE VIEW collabo_reporting.workspaces WITH (security_barrier=true) AS
 SELECT o.id,o.name,o.created_at,o.billing_plan::text AS plan,
        o.subscription_status::text AS status,o.onboarding_status::text AS onboarding,
        o.current_period_end AS renewal,o.billing_interval::text AS cadence,
        o.billing_currency AS currency,
        COALESCE(m.seats,0)::integer AS seats, COALESCE(m.owners,0)::integer AS owners,
        COALESCE(c.whatsapp,false) AS whatsapp, COALESCE(c.shopify,false) AS shopify
 FROM public.organizations o
 LEFT JOIN (
   SELECT organization_id,count(*) AS seats,count(*) FILTER (WHERE role='OWNER') AS owners
   FROM public.organization_members WHERE is_active GROUP BY organization_id
 ) m ON m.organization_id=o.id
 LEFT JOIN (
   SELECT organization_id,bool_or(platform='WHATSAPP') AS whatsapp,bool_or(platform='SHOPIFY') AS shopify
   FROM public.channels WHERE is_enabled AND status IN ('CONNECTED','SYNCING') GROUP BY organization_id
 ) c ON c.organization_id=o.id
 WHERE o.deleted_at IS NULL;
CREATE VIEW collabo_reporting.usage WITH (security_barrier=true) AS
 SELECT period,currency,status::text AS status,count(*)::integer AS bills,
        sum(subtotal)::text AS subtotal,sum(tax)::text AS tax,sum(total)::text AS total,
        count(*) FILTER (WHERE subtotal IS NULL OR tax IS NULL OR total IS NULL
          OR subtotal+tax<>total OR subtotal<0 OR tax<0)::integer AS incomplete
 FROM public.usage_bills WHERE currency='INR'
 GROUP BY period,currency,status;
REVOKE ALL ON ALL TABLES IN SCHEMA collabo_reporting FROM PUBLIC;
GRANT USAGE ON SCHEMA collabo_reporting TO collabo_report;
GRANT SELECT ON collabo_reporting.workspaces,collabo_reporting.usage TO collabo_report;
COMMIT;
