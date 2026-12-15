import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';

export const token = () => randomBytes(32).toString('base64url');
export const hash = s => createHash('sha256').update(s).digest('hex');
export class Denied extends Error {}
export function requireThat(condition) {
  if (!condition) throw new Denied();
}
const minute = 60_000;
export const idle = 10 * minute;
export const lifetime = 30 * minute;
export const roles = ['owner', 'finance', 'support'];

// Single private console instance. The CLI and HTTP process use the same local
// volume. No shared merchant tokens, credential store or reset-by-email path.
export function openState(path, now = Date.now) {
  requireThat(path === ':memory:' || (isAbsolute(path) && path.endsWith('.sqlite')));
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS staff (
      handle TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('owner','finance','support')),
      invite TEXT UNIQUE, expires INTEGER NOT NULL, credential TEXT UNIQUE,
      public_key BLOB, counter INTEGER, fingerprint TEXT UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('invited','pending','active','revoked'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS challenges (
      digest TEXT PRIMARY KEY, challenge TEXT NOT NULL, handle TEXT REFERENCES staff(handle),
      expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, handle TEXT NOT NULL REFERENCES staff(handle),
      started INTEGER NOT NULL, seen INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, happened INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, subject TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS no_edit BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
    CREATE TRIGGER IF NOT EXISTS no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
    CREATE TABLE IF NOT EXISTS reviews (
      workspace TEXT PRIMARY KEY, version INTEGER NOT NULL, flag TEXT NOT NULL,
      actor TEXT NOT NULL, changed INTEGER NOT NULL
    ) STRICT;
  `);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  const record = (actor, action, subject = '') => {
    db.prepare('INSERT INTO audit(happened,actor,action,subject) VALUES(?,?,?,?)').run(now(), actor, action, subject);
  };
  const session = secret => {
    requireThat(typeof secret === 'string' && /^[\w-]{43}$/.test(secret));
    const user = db.prepare(`SELECT label,role,handle,started FROM sessions JOIN staff USING(handle)
      WHERE digest=? AND state='active' AND started>? AND seen>?`).get(hash(secret), now()-lifetime, now()-idle);
    requireThat(user);
    return user;
  };
  return {
    close: () => db.close(),
    record,
    invite(label, role) {
      requireThat(typeof label === 'string' && /^[a-z][a-z0-9.-]{2,39}$/.test(label) && roles.includes(role));
      return transaction(() => {
        const secret = token();
        db.prepare("INSERT INTO staff(handle,label,role,invite,expires,state) VALUES(?,?,?,?,?,'invited')")
          .run(token(),label,role,hash(secret),now()+10*minute);
        record('operator','invite.'+role,label);
        return secret;
      });
    },
    list: () => db.prepare('SELECT label,role,state,fingerprint FROM staff ORDER BY label').all(),
    approval(label, fingerprint) {
      transaction(() => {
        requireThat(typeof fingerprint === 'string' && /^[a-f0-9]{32}$/.test(fingerprint));
        requireThat(db.prepare(`UPDATE staff SET state='active' WHERE label=? AND fingerprint=?
          AND state='pending' AND expires>?`).run(label,fingerprint,now()).changes === 1);
        record('operator','approve',label);
      });
    },
    revoke(label) {
      transaction(() => {
        const row = db.prepare("UPDATE staff SET state='revoked',invite=NULL WHERE label=? AND state!='revoked' RETURNING handle").get(label);
        requireThat(row);
        db.prepare('DELETE FROM sessions WHERE handle=?').run(row.handle);
        db.prepare('DELETE FROM challenges WHERE handle=?').run(row.handle);
        record('operator','revoke',label);
      });
    },
    invited(secret) {
      requireThat(typeof secret === 'string' && /^[\w-]{43}$/.test(secret));
      const row = db.prepare("SELECT handle,label FROM staff WHERE invite=? AND state='invited' AND expires>?").get(hash(secret),now());
      requireThat(row);
      return row;
    },
    challenge(challenge, handle = null) {
      const nonce = token();
      db.prepare('DELETE FROM challenges WHERE expires<=?').run(now());
      db.prepare('DELETE FROM sessions WHERE started<=? OR seen<=?').run(now()-lifetime, now()-idle);
      db.prepare('INSERT INTO challenges VALUES(?,?,?,?)').run(hash(nonce),challenge,handle,now()+2*minute);
      return nonce;
    },
    consume(nonce, registration) {
      requireThat(typeof nonce === 'string');
      const row = db.prepare('DELETE FROM challenges WHERE digest=? RETURNING *').get(hash(nonce));
      requireThat(row && row.expires > now() && Boolean(row.handle) === registration);
      return row;
    },
    enrol(handle, credential) {
      return transaction(() => {
        const fingerprint = hash(credential.publicKey).slice(0,32);
        const row = db.prepare(`UPDATE staff SET state='pending',invite=NULL,credential=?,public_key=?,counter=?,
          fingerprint=?,expires=? WHERE handle=? AND state='invited' AND expires>? RETURNING label`)
          .get(credential.id,credential.publicKey,credential.counter,fingerprint,now()+10*minute,handle,now());
        requireThat(row);
        record(row.label,'enrolled.pending');
        return fingerprint;
      });
    },
    active(id) {
      requireThat(typeof id === 'string' && id.length <= 1500);
      const row = db.prepare("SELECT * FROM staff WHERE credential=? AND state='active'").get(id);
      requireThat(row);
      return row;
    },
    login(row, counter) {
      return transaction(() => {
        const secret = token();
        requireThat(db.prepare("UPDATE staff SET counter=? WHERE handle=? AND state='active' AND counter=?")
          .run(counter,row.handle,row.counter).changes === 1);
        db.prepare('DELETE FROM sessions WHERE handle=?').run(row.handle);
        db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(hash(secret),row.handle,now(),now());
        record(row.label,'sign-in');
        return secret;
      });
    },
    session,
    logout(secret) {
      transaction(() => {
        const ended = db.prepare('DELETE FROM sessions WHERE digest=? RETURNING handle').get(hash(secret || ''));
        if (ended) record(db.prepare('SELECT label FROM staff WHERE handle=?').get(ended.handle).label,'sign-out');
      });
    },
    read(secret, page) {
      return transaction(() => {
        const staff = session(secret);
        requireThat(['dashboard','directory','usage','audit'].includes(page));
        if (page === 'audit') requireThat(staff.role === 'owner');
        if (page === 'usage') requireThat(staff.role !== 'support');
        db.prepare('UPDATE sessions SET seen=? WHERE digest=?').run(now(),hash(secret));
        record(staff.label,'view.'+page);
        return { label: staff.label, role: staff.role, expires:Math.min(staff.started+lifetime,now()+idle) };
      });
    },
    logs: () => db.prepare('SELECT id,happened,actor,action,subject FROM audit ORDER BY id DESC LIMIT 100').all(),
    reviewFor: id => db.prepare('SELECT version,flag,changed,actor FROM reviews WHERE workspace=?').get(id),
    review(secret, id, flag, version) {
      transaction(() => {
        const staff = session(secret);
        requireThat(staff.role === 'owner' && ['clear','check-billing','check-setup'].includes(flag));
        const before = this.reviewFor(id);
        requireThat((before?.version ?? 0) === version);
        db.prepare('INSERT OR REPLACE INTO reviews VALUES(?,?,?,?,?)').run(id,version+1,flag,staff.label,now());
        record(staff.label,'flag.'+(before?.flag ?? 'clear')+'.'+flag,id);
      });
    },
  };
}
