import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { existingAdmission, keyedSubmissionId, recoverFlueAdmission } from '../src/admission-recovery.ts';

const agent = 'spawn-backroom-v1';
const intent = { binding_ref: 'binding', binding_hash: `sha256:${'a'.repeat(64)}`,
  conversation_id: 'conversation', delivery_key: 'delivery' };
const acceptedAt = '2026-12-01T00:00:00.000Z';

async function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE flue_agent_submissions (submission_id TEXT PRIMARY KEY, kind TEXT, payload TEXT, accepted_at INTEGER, canonical_ready_at INTEGER)');
  const submissionId = await keyedSubmissionId(agent, intent);
  const input = { kind: 'dispatch', submissionId, agent, id: intent.conversation_id,
    initialData: { binding_ref: intent.binding_ref, binding_hash: intent.binding_hash }, acceptedAt };
  let infoReads = 0;
  const sql = { exec(query: string, ...params: string[]) {
    assert.match(query, /^SELECT /, 'recovery must not modify submission storage');
    return db.prepare(query).all(...params);
  } } as unknown as Pick<SqlStorage, 'exec'>;
  const info = async () => { infoReads++; return { exists: true, uid: 'original' }; };
  const insert = (value = input, ready: number | null = Date.parse(acceptedAt), kind = 'dispatch') => {
    db.prepare('INSERT OR REPLACE INTO flue_agent_submissions VALUES (?, ?, ?, ?, ?)')
      .run(submissionId, kind, JSON.stringify(value), Date.parse(acceptedAt), ready);
  };
  return { db, input, sql, info, insert, submissionId, infoReads: () => infoReads };
}

test('read-only Flue lookup returns only a completed original admission', async () => {
  const f = await fixture();
  try {
    assert.equal(await recoverFlueAdmission(agent, f.sql, intent, f.info), null);
    f.insert(f.input, null);
    assert.equal(await recoverFlueAdmission(agent, f.sql, intent, f.info), null);
    assert.equal(f.infoReads(), 0);
    f.insert();
    assert.deepEqual(await recoverFlueAdmission(agent, f.sql, intent, f.info), {
      submissionId: f.submissionId, acceptedAt, uid: 'original', deduplicated: true,
    });
  } finally { f.db.close(); }
});

test('read-only Flue lookup refuses crossed original identity and malformed receipts', async () => {
  const f = await fixture();
  try {
    for (const input of [
      { ...f.input, agent: 'other' }, { ...f.input, id: 'other' },
      { ...f.input, submissionId: 'other' }, { ...f.input, acceptedAt: '2026-12-02T00:00:00.000Z' },
      { ...f.input, initialData: { ...f.input.initialData, binding_ref: 'other' } },
      { ...f.input, initialData: { ...f.input.initialData, binding_hash: `sha256:${'b'.repeat(64)}` } },
    ]) {
      f.insert(input);
      await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, f.info), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
    }
    f.insert(f.input, Date.parse(acceptedAt), 'direct');
    await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, f.info), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
    f.insert();
    await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, async () => ({ exists: false })), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
    await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, async () => ({ exists: true, uid: '' })));
    await assert.rejects(
      recoverFlueAdmission(agent, f.sql, intent, async () => null as never),
      /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
  } finally { f.db.close(); }
});

test('native admission lookup treats only a missing receipt as absence', async () => {
  assert.equal(await existingAdmission(async () => null, 'NATIVE_ADMISSION_NOT_RECORDED'), null);
  assert.equal(await existingAdmission(async () => { throw new Error('NATIVE_ADMISSION_NOT_RECORDED'); }, 'NATIVE_ADMISSION_NOT_RECORDED'), null);
  await assert.rejects(existingAdmission(async () => { throw new Error('NATIVE_AUTHORITY_REVOKED'); }, 'NATIVE_ADMISSION_NOT_RECORDED'), /NATIVE_AUTHORITY_REVOKED/);
  await assert.rejects(existingAdmission(async () => ({ submissionId: 'incomplete' }), 'NATIVE_ADMISSION_NOT_RECORDED'));
});

test('read-only Flue lookup refuses a corrupt stored row instead of issuing or leaking', async () => {
  const f = await fixture();
  try {
    const raw = (payload: string, ready: number | string) => f.db.prepare(
      'INSERT OR REPLACE INTO flue_agent_submissions VALUES (?, ?, ?, ?, ?)',
    ).run(f.submissionId, 'dispatch', payload, Date.parse(acceptedAt), ready);
    // Malformed payload JSON is a mismatch, not a raw SyntaxError.
    raw('{not json', Date.parse(acceptedAt));
    await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, f.info), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
    // A ready marker that is not a timestamp at or after acceptance is not
    // materialization evidence.
    for (const ready of [0, -1, Date.parse(acceptedAt) - 1, 'ready']) {
      raw(JSON.stringify(f.input), ready);
      await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, f.info), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
    }
    assert.equal(f.infoReads(), 0);
  } finally { f.db.close(); }
});

test('read-only Flue lookup refuses a canonical-ready time before acceptance', async () => {
  const f = await fixture();
  try {
    f.insert(f.input, Date.parse(acceptedAt) - 1);
    await assert.rejects(recoverFlueAdmission(agent, f.sql, intent, f.info), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
    f.insert();
    assert.equal((await recoverFlueAdmission(agent, f.sql, intent, f.info))?.acceptedAt, acceptedAt);
  } finally { f.db.close(); }
});

test('keyed submission id refuses names that shift the frozen key fields', async () => {
  // "a\nb" + "c" and "a" + "b\nc" join to the same newline-separated
  // string, so either spelling must refuse instead of hashing to the
  // other agent's submission id.
  await assert.rejects(
    keyedSubmissionId('a\nb', { ...intent, conversation_id: 'c', delivery_key: 'd' }),
    /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
  await assert.rejects(
    keyedSubmissionId('a', { ...intent, conversation_id: 'b\nc', delivery_key: 'd' }),
    /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
  await assert.rejects(
    keyedSubmissionId(agent, { ...intent, delivery_key: 'd\ne' }),
    /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
  // A research conversation joins its parts with "~" and still hashes.
  assert.match(
    await keyedSubmissionId(agent, { ...intent, conversation_id: 'spawn-research-v2~a~b~c' }),
    /^sub_ik_[0-9a-f]{32}$/);
});
