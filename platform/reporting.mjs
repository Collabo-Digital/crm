import pg from 'pg';
import { readFileSync } from 'node:fs';
import { requireThat } from './state.mjs';

// Fail closed if connected as an application user, a privileged role, or a
// user with even column-level access to CRM tables. Only views are required.
export async function reporting(pool) {
  const result = await pool.query(`
    SELECT current_user='collabo_report'
    AND current_setting('transaction_read_only')='on'
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=r.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
      AND (has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
        OR has_table_privilege(c.oid,'DELETE,TRUNCATE,TRIGGER')))
    AND has_table_privilege('collabo_reporting.workspaces','SELECT')
    AND has_table_privilege('collabo_reporting.usage','SELECT') AS limited
    FROM pg_catalog.pg_roles r WHERE rolname=current_user`);
  if (!result.rows[0]?.limited) throw Error('Restricted reporting login required');
  return {
    async dashboard() {
      const { rows } = await pool.query(`SELECT count(*)::int AS workspaces,
        count(*) FILTER(WHERE status='ACTIVE')::int AS active,
        count(*) FILTER(WHERE status IN ('PENDING','HALTED'))::int AS attention,
        count(*) FILTER(WHERE onboarding IN ('PENDING','IN_PROGRESS'))::int AS setup,
        count(*) FILTER(WHERE whatsapp)::int AS whatsapp,
        count(*) FILTER(WHERE shopify)::int AS shopify,
        count(*) FILTER(WHERE owners=0)::int AS missing_owner,
        sum(seats)::int AS seats,
        count(*) FILTER(WHERE status='ACTIVE' AND currency='INR' AND cadence='MONTHLY' AND plan='BASIC')::int AS basic,
        count(*) FILTER(WHERE status='ACTIVE' AND currency='INR' AND cadence='MONTHLY' AND plan='GROWTH')::int AS growth
        FROM collabo_reporting.workspaces`);
      return rows[0];
    },
    async directory({ search='', page=1 }) {
      requireThat(typeof search==='string' && search.length<=80 && Number.isInteger(page) && page>=1 && page<=10000);
      const { rows }=await pool.query(`SELECT id,name,plan,status,onboarding,seats,owners,renewal,whatsapp,shopify
        FROM collabo_reporting.workspaces WHERE strpos(lower(name), lower($1))>0 OR id=$1
        ORDER BY created_at DESC,id LIMIT 26 OFFSET $2`, [search.trim(),(page-1)*25]);
      return { page, more:rows.length>25, items:rows.slice(0,25) };
    },
    async exists(id) {
      return (await pool.query('SELECT 1 FROM collabo_reporting.workspaces WHERE id=$1',[id])).rowCount===1;
    },
    async usage({ period }) {
      requireThat(typeof period==='string' && /^20\d\d-(0[1-9]|1[012])$/.test(period));
      const { rows }=await pool.query(`SELECT status,bills,subtotal,tax,total,incomplete FROM collabo_reporting.usage
        WHERE period=$1 AND currency='INR' ORDER BY status`,[period]);
      return rows;
    },
  };
}

export function connect(env) {
  // No fallback to the CRM's DATABASE_URL. Do not accept URI TLS overrides.
  for (const key of ['REPORT_HOST','REPORT_DB','REPORT_PASSWORD_FILE','REPORT_CA_FILE']) {
    if (!env[key]) throw Error('Missing '+key);
  }
  return new pg.Pool({
    host:env.REPORT_HOST, port:Number(env.REPORT_PORT || 5432), database:env.REPORT_DB,
    user:'collabo_report',password:readFileSync(env.REPORT_PASSWORD_FILE,'utf8').trim(),
    ssl:{ rejectUnauthorized:true, ca:readFileSync(env.REPORT_CA_FILE,'utf8') },
    max:3, connectionTimeoutMillis:4000, statement_timeout:4000, query_timeout:6000,
    options:'-c default_transaction_read_only=on -c search_path=pg_catalog',
  });
}
