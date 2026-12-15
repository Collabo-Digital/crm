import { openState } from './state.mjs';
import { connect, reporting } from './reporting.mjs';
import { createPortal } from './portal.mjs';

process.umask(0o077);
const env = process.env;
if (env.PLATFORM_ORIGIN !== 'https://admin.collabo.store' || !env.PLATFORM_STATE?.startsWith('/')) {
  throw Error('Set the dedicated HTTPS origin and absolute path to private staff storage.');
}
const pool = connect(env);
pool.on('error', () => console.error('Reporting connection unavailable'));
const reports = await reporting(pool);
const state = openState(env.PLATFORM_STATE);
const server = createPortal({origin:env.PLATFORM_ORIGIN,state,reports});
server.listen(5055, env.PLATFORM_CONTAINER==='yes' ? '0.0.0.0' : '127.0.0.1', () => console.log('Staff console started'));
