import { openState } from './state.mjs';
process.umask(0o077);
const [cmd, label, arg] = process.argv.slice(2);
if (!process.env.PLATFORM_STATE) throw Error('Set PLATFORM_STATE to the private staff database path.');
const state = openState(process.env.PLATFORM_STATE);
try {
  if (cmd === 'invite' && process.stdout.isTTY) {
    console.log('Private single-use enrolment code, valid for ten minutes. Never send to chat or put in URLs.');
    console.log(state.invite(label, arg));
  } else if (cmd === 'approve') {
    state.approval(label,arg);
    console.log('Enrolment approved.');
  } else if (cmd === 'revoke') {
    state.revoke(label);
    console.log('Credential and sessions revoked.');
  } else if (cmd === 'lockdown' && label === 'CONFIRM') {
    state.lockdown();
    console.log('Access locked. All sessions, open invitations and pending approvals invalidated.');
  } else if (cmd === 'resume' && label === 'CONFIRM') {
    state.resume();
    console.log('Access resumed. Fresh passkey login required.');
  } else if (cmd === 'list') {
    console.table(state.list());
  } else {
    throw Error();
  }
} catch {
  console.error('No change. Use a private terminal. Commands: invite LABEL owner|finance|support, list, approve LABEL FINGERPRINT, revoke LABEL, lockdown CONFIRM, resume CONFIRM. Use a new label per device.');
  process.exitCode=1;
} finally {
  state.close();
}
