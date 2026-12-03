import assert from 'node:assert/strict';
import test from 'node:test';
import { loadWorkload, makeBlindSheet, runRadioComparison } from '../../scripts/Compare-RadioHosts.mjs';
import { messagesFor } from '../local-language-model.mjs';

const workload = await loadWorkload();
function fakeProvider(generate, start = async () => {}, host = 'local') {
  return {start, generate, status: () => ({
    state: 'READY', host, modelId: 'qwen3.5:4b-q4_K_M', modelDigest: '0'.repeat(64)
  }), stop: async () => {}};
}

test('matched run sends only each case context, counts each attempt and preserves errors', async () => {
  let calls = 0;
  const provider = fakeProvider(async (context, {signal}) => {
    const testCase = workload.cases[calls++];
    assert.deepEqual(context, testCase.context);
    assert.equal(signal.aborted, false);
    assert(!JSON.stringify(messagesFor(context)).includes(testCase.criteria));
    if (calls === 2) throw Object.assign(new Error('Synthetic transport failure'), {code: 'FAKE_FAILURE'});
    return 'Fixture reply';
  });
  const report = await runRadioComparison({host: 'local', provider, workload});
  assert.equal(calls, workload.cases.length);
  assert.equal(report.summary.attempted, calls);
  assert.equal(report.summary.returned, calls - 1);
  assert.equal(report.cases[1].error.code, 'FAKE_FAILURE');
  assert.equal(report.cases[1].text, null);
  assert.equal(report.cases[0].position, 'FIRST_REQUEST_AFTER_PROVIDER_START');
  assert.equal(report.cases[1].position, 'SUBSEQUENT_REQUEST');
  assert.equal(report.modelResidencyAtStart, 'UNKNOWN');
  assert.equal(report.shutdown.state, 'RETURNED');
  assert.equal(report.summary.firstAudibleMs, null);
});

test('unavailable host records all unattempted cases and releases the provider', async () => {
  const provider = fakeProvider(assert.fail, async () => { throw new Error('Missing model'); });
  let stopped = false;
  provider.stop = async () => { stopped = true; };
  const report = await runRadioComparison({host: 'msi', provider, workload});
  assert.equal(report.startup.state, 'FAILED');
  assert.equal(report.summary.unattempted, workload.cases.length);
  assert.equal(report.summary.attempted, 0);
  assert.equal(stopped, true);
});

test('deadline aborts the request and accounts for every remaining case without further sends', async () => {
  let signal;
  const provider = fakeProvider(async (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  const report = await runRadioComparison({host: 'local', provider, workload, deadlineMs: 15});
  assert.equal(signal.aborted, true);
  assert.equal(report.summary.attempted, 1);
  assert.equal(report.summary.unattempted, workload.cases.length - 1);
  assert.equal(report.cases[0].error.code, 'COMPARISON_DEADLINE');
});

test('resolved startup without READY leaves every case uninvoked', async () => {
  const provider = fakeProvider(assert.fail);
  provider.status = () => ({state: 'STOPPED'});
  const report = await runRadioComparison({host: 'local', provider, workload});
  assert.equal(report.startup.error.code, 'PROVIDER_NOT_READY');
  assert.equal(report.startup.provider.state, 'STOPPED');
  assert.equal(report.summary.unattempted, workload.cases.length);
});

test('resolved startup with the wrong host cannot run even one request', async () => {
  const report = await runRadioComparison({host: 'msi', provider: fakeProvider(assert.fail), workload});
  assert.equal(report.startup.error.code, 'PROVIDER_IDENTITY_MISMATCH');
  assert.equal(report.summary.unattempted, workload.cases.length);
});

test('blind sheets preserve a review key while hiding routing, timings and error details', async () => {
  const reports = [];
  for (const host of ['local','msi']) {
    reports.push(await runRadioComparison({host, provider: fakeProvider(async () => 'Fixture reply', undefined, host), workload}));
  }
  const sheet = makeBlindSheet(reports, workload);
  assert.equal(sheet.matchingDigestsVerified, true);
  assert.equal(sheet.cases.length, workload.cases.length);
  for (const [index, row] of sheet.cases.entries()) {
    assert.deepEqual(row.samples.map(sample => sample.reviewId).sort(), reports.map(report => report.cases[index].reviewId).sort());
    for (const sample of row.samples) assert.deepEqual(Object.keys(sample), ['reviewId','state','text','grade','rationale']);
  }
  reports[1].startup.provider.modelDigest = 'different-synthetic-digest';
  assert.throws(() => makeBlindSheet(reports, workload), /digests differ/);
});

test('direct and historical bridge receipts on the same host can be scored together', async () => {
  const run = transport => runRadioComparison({
    host: 'local', transport, provider: fakeProvider(async () => 'Fixture reply'), workload
  });
  const direct = await run('direct');
  const bridge = await run('bridge');
  assert.equal(direct.transport, 'direct');
  assert.equal(bridge.transport, 'bridge');
  delete bridge.transport;
  const sheet = makeBlindSheet([direct, bridge], workload);
  assert.equal(sheet.matchingDigestsVerified, true);
  assert(!JSON.stringify(sheet).includes('ollama-loopback'));
  assert.throws(() => makeBlindSheet([bridge, bridge], workload), /distinct/);
});

test('Paired host rejects direct transport without starting the provider', async () => {
  const provider = fakeProvider(assert.fail, assert.fail, 'msi');
  await assert.rejects(runRadioComparison({host: 'msi', transport: 'direct', provider, workload}), /only on the local PC/);
});
