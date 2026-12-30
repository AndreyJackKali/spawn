import assert from 'node:assert/strict';
import test from 'node:test';
import { CONFORMANCE_CASES, EXECUTORS, runConformance, type ConformanceReply } from '../src/monid-conformance.ts';
import { fixtureConformanceHost } from './fixtures/monid-conformance-host.ts';

const ABOUT = { level: 'fixture' as const, sourceRevision: 'a'.repeat(40) };
const run = (...host: Parameters<typeof fixtureConformanceHost>) => runConformance(fixtureConformanceHost(...host), ABOUT);

test('native and connected agents get the same effects and the same refusals', async () => {
  const receipt = await run();
  assert.deepEqual(receipt.results.filter((result) => !result.passed), []);
  assert.ok(receipt.passed);
  assert.equal(receipt.results.length, CONFORMANCE_CASES.reduce((sum, item) => sum + item.executors.length, 0));
});

test('the list notices each way a host can get it wrong', async () => {
  const problems = async (...host: Parameters<typeof fixtureConformanceHost>) => {
    const receipt = await run(...host);
    assert.equal(receipt.passed, false);
    return new Map(receipt.results.filter((result) => !result.passed).map((result) => [`${result.case} ${result.executor}`, result.problems.map((item) => item.problem)]));
  };
  const none: Parameters<typeof fixtureConformanceHost>[0] = () => {};
  // The provider side.
  assert.ok((await problems(none, (sends) => sends.map((send) => ({ ...send, tenant: null })))).get('complete native')!.includes('tenant-missing'));
  assert.ok((await problems(none, (sends) => sends.map((send) => ({ ...send, tenant: 'master' })))).get('workspace-key connected-agent')!.includes('tenant-wrong'));
  assert.ok((await problems(none, (sends) => [...sends, ...sends.map((send) => ({ ...send, idempotencyKey: 'second' }))])).get('lost-reply native')!.includes('wrong-paid-runs'));
  assert.ok((await problems(none, (sends) => sends.map((send) => ({ ...send, idempotencyKey: null })))).get('repeat native')!.includes('wrong-paid-runs'));
  // The agent side.
  assert.ok((await problems(none, undefined, (reply, raw) => ({ reply, raw: `${raw} account-01` }))).get('complete connected-agent')!.includes('secret-shown'));
  let count = 0;
  const renamed = await problems(none, undefined, (reply, raw) => ({ raw, reply: reply.kind === 'operation' ? { ...reply, operationRef: `original-${count++}` } : reply }));
  for (const name of ['repeat native', 'restart connected-agent', 'lost-reply native']) assert.ok(renamed.get(name)!.includes('wrong-original'), name);
  const hidden = await problems(none, undefined, (reply, raw) => ({ raw, reply: reply.kind === 'operation' ? { ...reply, showsResult: false } : reply }));
  assert.deepEqual([hidden.get('complete native'), hidden.get('reviewer native')], [['result-missing'], ['result-missing']]);
  const twice = await problems(none, undefined, (reply, raw) => ({ raw, reply: reply.kind === 'options' ? { ...reply, tools: [...reply.tools.slice(1), reply.tools.at(-1)!] } : reply }));
  assert.deepEqual(twice.get('every-page native'), ['wrong-tools']);
  const leaked = await problems(none, undefined, (reply, raw) => ({ raw, reply: reply.kind === 'options' ? { ...reply, tools: [...reply.tools, 'route-withheld'] } : reply }));
  assert.deepEqual(leaked.get('withheld connected-agent'), ['wrong-tools']);
  // A host that lets everyone read.
  const open = await problems((h) => { Object.assign(h.w.ports.authority, { authorizeReconciliation: async () => 'result', authorizeStop: async () => 'allowed' }); });
  for (const name of ['participant-read native', 'participant-read connected-agent', 'result-withdrawn native', 'reviewer native']) assert.ok(open.get(name)?.includes('wrong-answer'), name);
  // Another room or owner is refused here even then.
  for (const name of ['other-room-read native', 'other-owner-read native', 'other-owner-read connected-agent', 'contact-only-read native']) assert.equal(open.get(name), undefined, name);
  assert.ok(open.get('result-withdrawn connected-agent')!.includes('result-shown'));
  // A host that gives the stage to whoever asks: the gate behind it still refuses, but with another answer.
  const loose = await problems((h) => { const ask = h.tools.handle.bind(h.tools); h.tools.handle = (_who, place, request) => ask(h.w.principal, { ...place, roomId: 'room-01' }, request); });
  for (const name of ['other-room-start native', 'other-owner-start native', 'participant-start native', 'contact-only-start native']) assert.deepEqual(loose.get(name), ['wrong-answer', 'wrong-answer', 'wrong-paid-runs'], name);
  assert.deepEqual(loose.get('other-owner-start connected-agent'), ['wrong-answer', 'wrong-paid-runs'], 'its list asks the host a second time');
  // A host that is down passes nothing.
  const down = await problems((h) => { h.tools.handle = async () => { throw new Error('db at 10.0.0.1'); }; });
  assert.ok([...down.values()].some((list) => list.includes('host-failed')));
});

test('a receipt names cases and fixed words only', async () => {
  const receipt = await run((h) => { h.tools.handle = async () => { throw new Error('room-01 owner-01 at 10.0.0.1'); }; });
  assert.deepEqual(Object.keys(receipt).sort(), ['casesDigest', 'level', 'passed', 'results', 'sourceRevision', 'version']);
  assert.doesNotMatch(JSON.stringify(receipt), /room-01|owner-01|agent-01|10\.0|original-/);
  await assert.rejects(runConformance(fixtureConformanceHost(), { level: 'installed-host', sourceRevision: 'main' }), /CONFORMANCE_SOURCE_INVALID/);
});

test('every case is different, and runs for both kinds of agent unless only one can meet it', () => {
  assert.equal(new Set(CONFORMANCE_CASES.map((item) => item.id)).size, CONFORMANCE_CASES.length);
  assert.deepEqual(CONFORMANCE_CASES.filter((item) => item.executors.length < EXECUTORS.length).map((item) => item.id), ['other-version']);
  for (const item of CONFORMANCE_CASES) assert.equal(item.effect === 'none', item.paidRuns === 0);
});

test('complete requires discovery even when starting and reading the tool succeed', async () => {
  const withList = (replace: (reply: Extract<ConformanceReply, { kind: 'options' }>) => ConformanceReply) =>
    run(undefined, undefined, (reply, raw) => ({ raw, reply: reply.kind === 'options' ? replace(reply) : reply }));
  const refused = await withList(() => ({ kind: 'refused', code: 'options' }));
  const empty = await withList(() => ({ kind: 'options', tools: [] }));
  const several = await withList((reply) => ({ ...reply, tools: [...reply.tools, 'another-tool'] }));

  const fixture = fixtureConformanceHost();
  const operation = await runConformance({
    async open(executor) {
      const room = await fixture.open(executor);
      let started: Awaited<ReturnType<typeof room.ask>> | undefined;
      return {
        ...room,
        async ask(role, through, action, operationRef) {
          if (action === 'run' && started) return started;
          const answer = await room.ask(role, through, action, operationRef);
          if (action !== 'list' || answer.reply.kind !== 'options') return answer;
          // Reuse this room's real run reference so the later read can still succeed.
          started = await room.ask(role, through, 'run', operationRef);
          assert.ok(started.reply.kind === 'operation');
          return { raw: answer.raw, reply: { ...started.reply, status: 'options' } };
        },
      };
    },
  }, ABOUT);

  for (const executor of EXECUTORS) {
    const complete = (receipt: typeof empty) => receipt.results.find((entry) => entry.case === 'complete' && entry.executor === executor)!;
    assert.deepEqual(complete(refused).problems, [{ step: 0, problem: 'wrong-tools' }]);
    assert.deepEqual(complete(operation).problems, [{ step: 0, problem: 'wrong-tools' }]);
    assert.deepEqual(complete(empty).problems, [{ step: 0, problem: 'wrong-tools' }]);
    assert.equal(complete(several).passed, true);
  }
});
