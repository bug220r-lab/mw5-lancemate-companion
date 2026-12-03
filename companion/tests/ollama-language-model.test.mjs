// Synthetic coordinator responses only. No process, model or coordinator is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createOllamaLanguageModel } from '../ollama-language-model.mjs';

const context = { persona: { id: 'scout', callsign: 'Sparrow' }, request: { text: 'Identify yourself.' },
  speakerId: 'charlie', facts: [], history: [] };
const modelId = 'qwen3.5:4b-q4_K_M';
const digest = 'a'.repeat(64);
const answer = '{"radio":"Sparrow reporting.","end":"MW5_END"}';

function fixture({ host = 'msi', rawAnswer = answer, loaded = true, transform = () => {}, intercept } = {}) {
  const calls = [];
  let id, action;
  const state = { available: true, hosts: [{ id: host, available: true, runtimeVersion: '0.1' }],
    models: [{ id: modelId, host, digest, eligible: true, stale: false, loaded, verified: { text: true } }] };
  const compact = status => ({ id, action, status });
  const result = { sources: [], answer: rawAnswer, answerTruncated: false,
    routingDecision: { answerMetrics: { runSeconds: 0.5, runtime: { eval_count: 18 } } },
    answerSha256: createHash('sha256').update(rawAnswer).digest('hex') };
  const provenance = { contextScope: 'supplied_text_only', sources: [], projectIds: [], runtimeVersion: '0.1',
    effectiveSettings: { value: { contextTokens: 2048, responseTokens: 128 } }, model: { id: modelId, host, digest } };
  async function call(name, args) {
    calls.push({ name, args });
    if (['submit_analysis', 'refresh_models'].includes(name)) { id = args.requestId; action = name; }
    const override = intercept?.(name, args, compact);
    if (override !== undefined) return override;
    const responses = { get_ai_state: state, refresh_models: compact('completed'),
      submit_analysis: compact('queued'), get_job: compact('completed'),
      get_result: { ...compact('completed'), result, provenance }, cancel_job: compact('cancelled') };
    const row = responses[name];
    assert.ok(row, 'unexpected coordinator operation: ' + name);
    transform(name, row);
    return row;
  }
  return { model: createOllamaLanguageModel({ host }, { call, pollMs: 1 }), calls };
}

for (const host of ['local', 'msi']) {
  test(host + ' uses only the selected model and supplied scenario', async () => {
    const { model, calls } = fixture({ host });
    assert.equal(model.status().state, 'NEW');
    assert.equal(calls.length, 0);
    assert.equal((await model.start()).modelDigest, digest);
    assert.equal(await model.generate(context), 'Sparrow reporting.');
    const body = calls.find(row => row.name === 'submit_analysis').args;
    assert.match(body.requestId, /^[0-9a-f]{32}$/);
    assert.equal(model.status().lastRequestId, body.requestId);
    assert.equal(body.contextScope, 'supplied_text_only');
    assert.equal(body.host, host);
    assert.equal(body.model, modelId);
    assert.match(body.text, /Sparrow/);
    assert.match(body.text, /MW5_END/);
    assert.equal(model.status().lastGenerationTimings.eval_count, 18);
    assert.equal(model.status().settings.contextTokens, 2048);
    assert.equal((await model.stop()).state, 'STOPPED');
    assert.deepEqual(calls.map(row => row.name), ['get_ai_state', 'submit_analysis', 'get_job', 'get_result']);
  });
}

test('absent selected model never falls back to another host', async () => {
  const { model, calls } = fixture({ transform(name, row) { if (name === 'get_ai_state') row.models[0].host = 'local'; } });
  await assert.rejects(model.start(), /OLLAMA_MODEL_UNAVAILABLE/);
  await assert.rejects(model.generate(context), /MODEL_NOT_READY/);
  assert.deepEqual(calls.map(row => row.name), ['get_ai_state', 'refresh_models', 'get_ai_state']);
});

test('explicit cold Paired host startup verifies and discards one ordinary warm-up reply', async () => {
  const rawAnswer = 'Ready for a question.';
  const { model, calls } = fixture({ loaded: false, rawAnswer });
  const ready = await model.start();
  assert.equal(ready.loadedAtStart, false);
  assert.equal(ready.state, 'READY');
  assert.ok(ready.startupWarmupMs >= 0 && ready.startupMs >= ready.startupWarmupMs);
  assert.equal(ready.warmupAnswerSha256, createHash('sha256').update(rawAnswer).digest('hex'));
  assert.equal(ready.lastRequestId, null);
  assert.equal(ready.lastGenerationTimings, null);
  assert.ok(!JSON.stringify(ready).includes(rawAnswer));
  const selected = calls.find(row => row.name === 'submit_analysis').args;
  assert.deepEqual(selected, { requestId: ready.lastWarmupRequestId, model: modelId, host: 'msi',
    contextScope: 'supplied_text_only', text: 'Companion startup warm-up. Reply with one short word.' });
  await model.stop();
  assert.deepEqual(calls.map(row => row.name), ['get_ai_state', 'submit_analysis', 'get_job', 'get_result']);
});

test('wrong warm-up provenance prevents reporting READY', async () => {
  const { model } = fixture({ loaded: false, transform(name, row) {
    if (name === 'get_result') row.provenance.model.digest = 'd'.repeat(64);
  } });
  await assert.rejects(model.start(), /OLLAMA_PROVENANCE_MISMATCH/);
  assert.equal(model.status().state, 'FAILED');
  await model.stop();
});

test('empty warm-up answer never becomes READY and never issues a second submission', async () => {
  const { model, calls } = fixture({ loaded: false, rawAnswer: '  ' });
  await assert.rejects(model.start(), /OLLAMA_INCOMPLETE_ANSWER/);
  assert.equal(model.status().state, 'FAILED');
  assert.equal(calls.filter(row => row.name === 'submit_analysis').length, 1);
  await model.stop();
});

test('stopping during cold startup waits for the owned warm-up cancellation', async () => {
  const ack = Promise.withResolvers(), loading = Promise.withResolvers();
  const { model, calls } = fixture({ loaded: false, intercept(name, args) {
    if (name === 'submit_analysis') { loading.resolve(args.requestId); return ack.promise; }
  } });
  const starting = model.start();
  const id = await loading.promise;
  const stopping = model.stop();
  ack.resolve({ id, action: 'submit_analysis', status: 'queued' });
  await assert.rejects(starting, /START_CANCELLED/);
  assert.equal((await stopping).state, 'STOPPED');
  assert.deepEqual(calls.filter(row => row.name === 'cancel_job').map(row => row.args), [{ id }]);
  assert.ok(!calls.some(row => row.name === 'request_unload'));
});

test('start refreshes stale cache once and accepts newly observed exact model', async () => {
  let stale = true;
  const { model, calls } = fixture({ transform(name, row) {
    if (name === 'get_ai_state') row.models[0].stale = stale;
    if (name === 'refresh_models') stale = false;
  } });
  assert.equal((await model.start()).state, 'READY');
  assert.deepEqual(calls.map(row => row.name), ['get_ai_state', 'refresh_models', 'get_ai_state']);
  await model.stop();
});

test('unqualified model reports the missing text calibration before any submission', async () => {
  const { model, calls } = fixture({ transform(name, row) {
    if (name === 'get_ai_state') row.models[0].verified = {};
  } });
  await assert.rejects(model.start(), /OLLAMA_TEXT_CALIBRATION_REQUIRED/);
  assert.deepEqual(calls.map(row => row.name), ['get_ai_state']);
  await model.stop();
});

test('empty backend analysis reports its reason while protecting the preview', async () => {
  const { model } = fixture({ transform(name, row) {
    if (name === 'get_job') { row.status = 'failed'; row.errorCode = 'empty_analysis_response'; }
  } });
  await model.start();
  await assert.rejects(model.generate(context), /OLLAMA_EMPTY_ANALYSIS_RESPONSE/);
  assert.equal(model.status().lastError, 'OLLAMA_EMPTY_ANALYSIS_RESPONSE');
  await model.stop();
});

for (const [title, rawAnswer] of [
  ['token-cut answer', '{"radio":"Hello there"'], ['missing finish marker', '{"radio":"Here."}'],
  ['trailing text', answer + ' unfinished'], ['duplicate radio field', '{"radio":"x","radio":"y","end":"MW5_END"}'],
  ['hidden reasoning', '{"radio":"<think>Analyze this</think>","end":"MW5_END"}'],
  ['tool text', '{"radio":"<tool_call>{}</tool_call>","end":"MW5_END"}'],
  ['extra object member', '{"radio":"Hi","end":"MW5_END","tool_calls":[]}'],
  ['oversized radio line', JSON.stringify({ radio: 'x'.repeat(257), end: 'MW5_END' })],
]) {
  test('rejects ' + title, async () => {
    const { model } = fixture({ rawAnswer });
    await model.start();
    await assert.rejects(model.generate(context), /OLLAMA_INVALID_RADIO/);
    assert.equal(model.status().state, 'READY');
    await model.stop();
  });
}

for (const [title, mutate, error] of [
  ['wrong result host', row => { row.provenance.model.host = 'local'; }, 'OLLAMA_PROVENANCE_MISMATCH'],
  ['wrong digest', row => { row.provenance.model.digest = 'b'.repeat(64); }, 'OLLAMA_PROVENANCE_MISMATCH'],
  ['unexpected context', row => { row.result.sources = [{}]; }, 'OLLAMA_PROVENANCE_MISMATCH'],
  ['truncated bridge result', row => { row.result.answerTruncated = true; }, 'OLLAMA_INCOMPLETE_ANSWER'],
  ['wrong answer hash', row => { row.result.answerSha256 = digest; }, 'OLLAMA_INCOMPLETE_ANSWER'],
]) {
  test('rejects ' + title, async () => {
    const { model } = fixture({ transform(name, row) { if (name === 'get_result') mutate(row); } });
    await model.start();
    await assert.rejects(model.generate(context), new RegExp(error));
    assert.equal(model.status().activeGeneration, false);
    await model.stop();
  });
}

test('cancel before submission acknowledgement uses the same job ID and drops the reply', async () => {
  const ack = Promise.withResolvers();
  const { model, calls } = fixture({ intercept(name) { if (name === 'submit_analysis') return ack.promise; } });
  await model.start();
  const signal = new AbortController();
  const generation = model.generate(context, { signal: signal.signal });
  assert.equal(model.status().state, 'GENERATING');
  const id = calls.find(call => call.name === 'submit_analysis').args.requestId;
  await assert.rejects(model.generate(context), /MODEL_BUSY/);
  signal.abort();
  const stopping = model.stop();
  ack.resolve({ id, action: 'submit_analysis', status: 'queued' });
  await assert.rejects(generation, /GENERATION_CANCELLED/);
  assert.equal((await stopping).state, 'STOPPED');
  assert.deepEqual(calls.filter(call => call.name === 'cancel_job').map(call => call.args), [{ id }]);
  assert.equal(calls.some(call => call.name === 'get_result'), false);
});

test('lost submission response cancels the owned ID without resubmitting', async () => {
  const { model, calls } = fixture({ intercept(name) { if (name === 'submit_analysis') throw new Error('OLLAMA_BRIDGE_UNAVAILABLE'); } });
  await model.start();
  await assert.rejects(model.generate(context), /OLLAMA_BRIDGE_UNAVAILABLE/);
  const id = calls.find(call => call.name === 'submit_analysis').args.requestId;
  assert.deepEqual(calls.filter(call => call.name === 'cancel_job').map(call => call.args), [{ id }]);
  assert.equal(model.status().pendingJobId, null);
  await model.stop();
});
