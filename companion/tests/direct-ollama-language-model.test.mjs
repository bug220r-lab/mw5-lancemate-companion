import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createDirectOllamaLanguageModel } from '../direct-ollama-language-model.mjs';
import { OLLAMA_MODEL_ID as model, radioPrompt } from '../ollama-language-model.mjs';

const digest = 'd8b0f5e9760cd1682034f292d7ef72ec46f432149be0df7574bf2d6e92e38c04';
const context = { persona: { id: 'scout', callsign: 'Sparrow' }, request: { text: 'Identify yourself.' },
  speakerId: 'charlie', facts: [], history: [] };
const line = 'Sparrow reporting.';
const answer = () => ({ model, done: true, done_reason: 'stop', total_duration: 130000000,
  eval_count: 21, message: { role: 'assistant', content: JSON.stringify({ radio: line, end: 'MW5_END' }) } });

for (const [scenario, statusCode, payload, error] of [
  ['redirect', 307, '', 'OLLAMA_HTTP_PROTOCOL_ERROR'],
  ['oversized', 200, 'x'.repeat(32769), 'OLLAMA_RESPONSE_TOO_LARGE'],
  ['duplicate field', 200, '{"version":"0.40.19","version":"1.2"}', 'OLLAMA_HTTP_PROTOCOL_ERROR'],
  ['invalid UTF-8', 200, Buffer.from([0xC3, 0x28]), 'OLLAMA_HTTP_PROTOCOL_ERROR'],
]) {
  test('loopback transport rejects ' + scenario + ' without contacting another endpoint', async t => {
    const requests = [];
    t.mock.method(http, 'request', (options, respond) => {
      requests.push(options);
      const request = new EventEmitter();
      request.end = () => {
        const result = Readable.from([Buffer.from(payload)]);
        Object.assign(result, { statusCode, complete: true, headers: { 'content-type': 'application/json',
          location: 'https://not-called.invalid' } });
        respond(result);
      };
      return request;
    });
    const provider = createDirectOllamaLanguageModel();
    await assert.rejects(provider.start(), new RegExp(error));
    assert.equal(requests.length, 1); assert.equal(requests[0].path, '/api/version');
    assert.equal(requests[0].hostname, '127.0.0.1'); assert.equal(requests[0].port, 11434);
    assert.equal(requests[0].agent, false); assert.equal(requests[0].method, 'GET');
  });
}
function fixture({ warm = false, hook } = {}) {
  const calls = [], installed = { model, name: model, digest };
  const request = async (endpoint, signal, body) => {
    signal.throwIfAborted(); calls.push({ endpoint, body });
    const replacement = hook?.({ endpoint, signal, body, installed, calls });
    if (replacement !== undefined) return replacement;
    if (endpoint === '/api/version') return { version: '0.40.19' };
    if (endpoint === '/api/tags') return { models: [installed] };
    if (endpoint === '/api/ps') return { models: warm ? [{ ...installed, context_length: 16384 }] : [] };
    if (endpoint === '/api/generate') { warm = true; return { model, response: '', done: true }; }
    if (endpoint === '/api/chat') return answer();
    throw new Error('Unexpected endpoint ' + endpoint);
  };
  return { provider: createDirectOllamaLanguageModel({ request }), calls, installed };
}
test('explicit start prewarms only a cold model and verifies its running digest before READY', async () => {
  const { provider, calls } = fixture();
  assert.deepEqual(calls, []);
  const state = await provider.start();
  assert.equal(state.modelDigest, digest); assert.equal(state.loadedAtStart, false);
  assert.equal(state.state, 'READY'); assert.equal(state.settings.residentContextTokens, 16384);
  assert.deepEqual(calls.map(x => x.endpoint), ['/api/version','/api/tags','/api/ps','/api/generate','/api/ps']);
  assert.deepEqual(calls[3].body, { model, stream: false, options: { num_ctx: 16384 } });
  await provider.stop();
  assert.equal(calls.length, 5);
});
test('direct text generation preserves the matched radio prompt and accepts only a complete envelope', async () => {
  const { provider, calls } = fixture({ warm: true });
  assert.equal((await provider.start()).loadedAtStart, true);
  const result = await provider.generate(context);
  assert.equal(result, line);
  const { body } = calls.find(x => x.endpoint === '/api/chat');
  assert.equal(body.think, false); assert.equal(body.stream, false);
  assert.deepEqual(body.options, { num_ctx: 16384, num_predict: 64 });
  assert.equal(Object.hasOwn(body, 'tools'), false);
  assert.equal(body.messages[0].role, 'system'); assert.match(body.messages[0].content, /Reference excerpts:\n\[\]$/);
  assert.deepEqual(body.messages[1], { role: 'user', content: radioPrompt(context) });
  const state = provider.status();
  assert.equal(state.lastGenerationTimings.eval_count, 21); assert.equal(state.lastGenerationTimings.loadedAtDispatch, true);
  assert.equal(state.lastGenerationTimings.total_duration, 130000000); assert.equal(state.settings.thinking, false);
  assert.equal(calls.some(x => x.endpoint === '/api/generate'), false);
  await provider.stop();
});
test('an unexpected installed digest or unconfirmed residency prevents startup', async () => {
  const wrong = fixture(); wrong.installed.digest = 'b'.repeat(64);
  await assert.rejects(wrong.provider.start(), /DIGEST_MISMATCH/);
  const missing = fixture({ hook: ({ endpoint }) => endpoint === '/api/ps' ? { models: [] } : undefined });
  await assert.rejects(missing.provider.start(), /RESIDENCY_UNCONFIRMED/);
  assert.ok(!wrong.calls.some(x => x.endpoint === '/api/chat'));
});

test('read-only warm admission cannot prewarm if the verified runner is evicted before start', async () => {
  let present = true;
  const { provider, calls } = fixture({ hook: ({ endpoint, installed }) => {
    if (endpoint === '/api/ps') return { models: present ? [{ ...installed, context_length: 16384 }] : [] };
  } });
  assert.equal(await provider.probeResident(), true);
  assert.equal(provider.status().state, 'NEW');
  assert.deepEqual(calls.map(x => x.endpoint), ['/api/tags', '/api/ps']);
  present = false;
  await assert.rejects(provider.start({ reuseOnly: true }), /OLLAMA_MODEL_EVICTED/);
  assert.ok(calls.every(x => x.body === undefined));
});
test('a reuse-only start cannot join a concurrent cold start, and a busy provider cannot be probed', async () => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const { provider } = fixture({ warm: true, hook: ({ endpoint }) => {
    if (endpoint === '/api/version') { entered.resolve(); return resume.promise; }
  } });
  const boot = provider.start();
  await entered.promise;
  await assert.rejects(provider.start({ reuseOnly: true }), /MODEL_BUSY/);
  await assert.rejects(provider.probeResident(), /MODEL_BUSY/);
  resume.resolve({ version: '0.40.19' }); await boot;
  await assert.rejects(provider.start({ reuseOnly: 'yes' }), /OLLAMA_INVALID_START_MODE/);
});
for (const [label, change] of [
  ['truncated', v => { v.done_reason = 'length'; }],
  ['nonterminal', v => { v.done = false; }],
  ['wrong model', v => { v.model = 'other'; }],
  ['tool call', v => { v.message.tool_calls = [{}]; }],
  ['thinking output', v => { v.message.thinking = 'private reasoning'; }],
  ['missing envelope', v => { v.message.content = line; }],
  ['duplicate key', v => { v.message.content = '{"radio":"old","radio":"new","end":"MW5_END"}'; }],
]) {
  test(label + ' reply is rejected', async () => {
    const { provider } = fixture({ warm: true, hook: ({ endpoint }) => {
      if (endpoint === '/api/chat') { const value = answer(); change(value); return value; }
    } });
    await provider.start(); await assert.rejects(provider.generate(context), /OLLAMA_/);
    assert.equal(provider.status().lastGenerationTimings, null);
    await provider.stop();
  });
}
test('stop aborts this dispatched request, keeps the slot until it drains, and never issues daemon commands', async () => {
  let enter, unstick, signalSeen;
  const entered = new Promise(resolve => { enter = resolve; });
  const { provider, calls } = fixture({ warm: true, hook: ({ endpoint, signal }) => {
    if (endpoint === '/api/chat') { signalSeen = signal; enter(); return new Promise(resolve => { unstick = resolve; }); }
  } });
  await provider.start();
  const generated = provider.generate(context);
  await entered; const stopped = provider.stop();
  assert.ok(signalSeen.aborted); assert.equal(provider.status().state, 'STOPPING');
  await assert.rejects(provider.generate(context), /MODEL_BUSY/);
  unstick(answer()); await assert.rejects(generated, /GENERATION_CANCELLED/); await stopped;
  assert.equal(provider.status().state, 'STOPPED');
  assert.deepEqual([...new Set(calls.map(x => x.endpoint))].sort(), ['/api/chat','/api/ps','/api/tags','/api/version']);
});
