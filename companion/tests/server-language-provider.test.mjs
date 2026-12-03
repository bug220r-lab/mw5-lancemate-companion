import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkbench } from '../server.mjs';
import { createOllamaLanguageModel, OLLAMA_MODEL_ID } from '../ollama-language-model.mjs';
import { createWorkbenchResources } from '../workbench-resources.mjs';

function model(host) {
  let state = 'STOPPED';
  return {
    starts: 0,
    status() { return { state, modelId: host, ownedPid: null }; },
    async start() { this.starts++; state = 'READY'; },
    async stop() { state = 'STOPPED'; },
    async generate() { return 'Radio check from ' + host; },
  };
}

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mw5-host-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hosts = {}, pinned = model('cpu'), speech = model('speech');
  speech.getState = speech.status;
  let monitoring = false;
  const resources = {
    admissions: 0, async admit() { this.admissions++; },
    status() { return { monitoring }; },
    stopWatch() { monitoring = false; },
    startWatch() { monitoring = true; },
  };
  const options = {
    settingsPath: path.join(dir, 'settings.json'), languageModel: pinned, speechEngine: speech,
    resourcePolicy: resources,
    ollamaModelFactory({ host }) { return hosts[host] = model(host); },
    directOllamaFactory() { return hosts.local = model('local'); },
    ...overrides,
  };
  const workbench = await createWorkbench(options);
  t.after(() => workbench.dispose());
  return { workbench, options, pinned, speech, resources, hosts };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

for (const [name, provider, warm, withSpeech, transport, expected] of [
  ['Paired host text', 'ollama-msi', null, false, 'interlinked-stdio', 'READY'],
  ['local warm text', 'ollama-local', true, false, 'ollama-loopback', 'READY'],
  ['local cold text', 'ollama-local', false, false, 'ollama-loopback', 'RESOURCE_ADMISSION_RAM'],
  ['local invalid probe', 'ollama-local', 'true', false, 'ollama-loopback', 'OLLAMA_INVALID_RESIDENCY'],
  ['Paired host plus voice', 'ollama-msi', null, true, 'interlinked-stdio', 'RESOURCE_ADMISSION_RAM'],
  ['local warm plus voice', 'ollama-local', true, true, 'ollama-loopback', 'RESOURCE_ADMISSION_RAM'],
  ['pinned text', 'pinned-cpu', null, false, 'ollama-loopback', 'RESOURCE_ADMISSION_RAM'],
  ['mismatched transport', 'ollama-msi', null, false, 'ollama-loopback', 'RESOURCE_ADMISSION_RAM'],
]) {
  test(name + ' chooses the appropriate startup reserve at 3 GiB available', async t => {
    const adapter = model('fixture');
    const base = adapter.status.bind(adapter), start = adapter.start.bind(adapter);
    adapter.status = () => ({ ...base(), host: provider === 'ollama-msi' ? 'msi' : 'local', settings: { transport } });
    let startOptions, probes = 0;
    adapter.start = async opts => { startOptions = opts; await start(); };
    adapter.probeResident = async () => { probes++; return warm; };
    const resourcePolicy = createWorkbenchResources({ freemem: () => 3 * 1024 ** 3,
      statfs: async () => ({bavail: 20 * 1024 ** 3, bsize: 1}) });
    const { workbench, speech } = await fixture(t, {
      resourcePolicy, languageModel: adapter, ollamaModelFactory: () => adapter, directOllamaFactory: () => adapter,
    });
    await workbench.act({ type: 'model_select', provider });
    await workbench.act({ type: 'models_start', withSpeech, allocation: 'external-text', reuseOnly: true });
    await settle(); await settle();
    const { language, error, resources } = workbench.state().localModels;
    assert.equal(expected === 'READY' ? language.state : error, expected);
    assert.equal(resources.monitoring, expected === 'READY');
    assert.equal(adapter.starts, expected === 'READY' ? 1 : 0);
    assert.equal(speech.starts, 0);
    assert.deepEqual(startOptions, name === 'local warm text' ? { reuseOnly: true } : undefined);
    assert.equal(probes, provider === 'ollama-local' && !withSpeech ? 1 : 0);
  });
}

test('stopping during a local residency probe discards its late success before any admission or start', async t => {
  const adapter = model('local'), pending = Promise.withResolvers();
  adapter.status = () => ({ state: 'STOPPED', host: 'local', settings: { transport: 'ollama-loopback' } });
  adapter.probeResident = () => pending.promise;
  const { workbench, resources } = await fixture(t, { directOllamaFactory: () => adapter });
  await workbench.act({ type: 'model_select', provider: 'ollama-local' });
  await workbench.act({ type: 'models_start', withSpeech: false });
  await assert.rejects(workbench.act({ type: 'model_select', provider: 'ollama-msi' }), /STOP_ENGINES_BEFORE_SWITCHING/);
  await workbench.act({ type: 'models_stop' });
  pending.resolve(true); await settle();
  assert.equal(resources.admissions, 0); assert.equal(adapter.starts, 0);
});

test('Paired host link loss during an accepted radio job keeps the stale line out of playback and permits explicit local recovery', { timeout: 20000 }, async t => {
  let reachable = true, remoteId, syntheses = 0;
  const lost = Promise.withResolvers(), calls = [];
  const call = async (operation, args) => {
    calls.push({ operation, id: args.id ?? args.requestId });
    if (!reachable) throw new Error('OLLAMA_BRIDGE_UNAVAILABLE');
    if (operation === 'get_ai_state') return {
      available: true, hosts: [{ id: 'msi', available: true, runtimeVersion: 'fixture' }],
      models: [{ host: 'msi', id: OLLAMA_MODEL_ID, digest: 'a'.repeat(64), eligible: true, stale: false, loaded: true, verified: { text: true } }],
    };
    if (operation === 'submit_analysis') {
      assert.equal(args.host, 'msi'); remoteId = args.requestId;
      return { id: remoteId, action: 'submit_analysis', status: 'queued' };
    }
    assert.equal(args.id, remoteId);
    if (operation === 'get_job') {
      reachable = false; lost.resolve(); throw new Error('OLLAMA_BRIDGE_UNAVAILABLE');
    }
    // Once reconnected, the companion learns the old remote job completed
    // during the outage. Its late result must never be fetched or played.
    if (operation === 'cancel_job') return { id: remoteId, action: 'submit_analysis', status: 'completed' };
    throw new Error('Unexpected transport operation ' + operation);
  };
  const { workbench, hosts, speech, pinned } = await fixture(t, {
    ollamaModelFactory: options => createOllamaLanguageModel(options, { call, pollMs: 50 }),
  });
  speech.synthesize = async () => { syntheses++; throw new Error('Unexpected synthesis'); };
  try {
    await workbench.act({ type: 'model_select', provider: 'ollama-msi' });
    await workbench.act({ type: 'models_start' }); await settle();
    await workbench.act({ type: 'demo' });
    await workbench.act({ type: 'preview_timing', allowSlow: true });
    await workbench.act({ type: 'converse', actorId: 'alpha', text: 'Check in.' });
    await lost.promise;
    assert.equal(workbench.state().localModels.language.pendingJobId, remoteId);
    const authored = await workbench.act({ type: 'mission_status', actorId: 'alpha', query: 'action_status' });
    assert.equal(authored.missionSpeech.grounding, 'AUTHORED_TEMPLATE_ONLY');
    assert.equal(authored.missionSpeech.delivery, 'TEXT_PREVIEW_ONLY');
    assert.equal(authored.last.audioGenerated, false);
    const deadline = performance.now() + 9000;
    while (workbench.state().localModels.language.state !== 'FAILED' && performance.now() < deadline) await delay(50);
    await settle();
    const failed = workbench.state();
    assert.equal(failed.localModels.language.lastError, 'OLLAMA_JOB_STOP_UNCONFIRMED');
    assert.equal(failed.localModels.language.pendingJobId, remoteId);
    assert.equal(failed.localModels.reply.status, 'REJECTED');
    assert.equal(failed.localModels.reply.text, undefined);
    assert.equal(failed.localModels.audio, null); assert.equal(failed.radio.playing, null);
    await assert.rejects(workbench.act({ type: 'synthesize_reply' }), /REPLY_STALE_OR_INELIGIBLE/);
    await assert.rejects(workbench.act({ type: 'model_select', provider: 'ollama-local' }), /STOP_ENGINES_BEFORE_SWITCHING/);
    assert.equal(hosts.local, undefined); assert.equal(pinned.starts, 0);
    reachable = true;
    const stopped = await workbench.act({ type: 'models_stop' });
    assert.equal(stopped.last.status, 'LOCAL_MODELS_STOPPED');
    assert.equal(stopped.localModels.reply, null); assert.equal(stopped.localModels.audio, null);
    assert.equal(stopped.radio.playing, null);
    assert.ok(calls.filter(c => c.operation === 'cancel_job').every(c => c.id === remoteId));
    assert.equal(calls.filter(c => c.operation === 'submit_analysis').length, 1);
    assert.equal(calls.some(c => c.operation === 'get_result'), false);
    assert.equal(syntheses, 0);
    await workbench.act({ type: 'model_select', provider: 'ollama-local' });
    await workbench.act({ type: 'models_start', withSpeech: false }); await settle();
    assert.equal(workbench.state().localModels.reply, null);
    await workbench.act({ type: 'converse', actorId: 'alpha', text: 'New local check.' }); await settle();
    const recovered = workbench.state();
    assert.equal(recovered.localModels.reply.text, 'Radio check from local');
    assert.equal(recovered.localModels.reply.dispatchable, false); assert.equal(recovered.control.nativeCalls, 0);
    assert.equal(recovered.radio.playing, null);
  } finally { reachable = true; }
});

test('simultaneous pilot and host saves keep one complete preference file across workbenches', async t => {
  const { workbench, options } = await fixture(t);
  const second = await createWorkbench(options);
  t.after(() => second.dispose());
  const pilotSettings = second.state().settings;
  pilotSettings.pilots[0].callsign = 'Rook';
  const results = await Promise.allSettled([
    workbench.act({ type: 'model_select', provider: 'ollama-msi' }),
    second.act({ type: 'settings', settings: pilotSettings }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const error = results.find(result => result.status === 'rejected').reason;
  assert.match(error.message, /SETTINGS_(SAVE_PENDING|CHANGED_RESTART_WORKBENCH)/);
  const winner = results.find(result => result.status === 'fulfilled').value.settings;
  assert.deepEqual(JSON.parse(await readFile(options.settingsPath, 'utf8')), winner);
});

test('Ollama host preference is inert, persists, and starts only the selected provider', async t => {
  const { workbench, options, pinned, speech, resources, hosts } = await fixture(t);
  const initialSettings = workbench.state().settings;
  assert.equal(initialSettings.languageProvider, 'pinned-cpu');
  await assert.rejects(workbench.act({ type: 'model_select', provider: 'https://unlisted.invalid' }), /INVALID_LANGUAGE_PROVIDER/);
  await workbench.act({ type: 'model_select', provider: 'ollama-msi' });
  assert.equal(hosts.msi.starts, 0);
  assert.equal(resources.admissions, 0);
  await workbench.act({ type: 'settings', settings: initialSettings });
  assert.equal(JSON.parse(await readFile(options.settingsPath, 'utf8')).languageProvider, 'ollama-msi');
  await assert.rejects(workbench.act({ type: 'models_start', provider: 'pinned-cpu' }), /LANGUAGE_PROVIDER_CHANGED/);
  await workbench.act({ type: 'models_start', provider: 'ollama-msi', withSpeech: false });
  await settle();
  assert.equal(hosts.msi.starts, 1); assert.equal(speech.starts, 0);
  assert.equal(resources.admissions, 1); assert.equal(resources.status().monitoring, true);
  assert.equal(workbench.state().localModels.canSelectProvider, false);
  await assert.rejects(workbench.act({ type: 'model_select', provider: 'ollama-local' }), /STOP_ENGINES_BEFORE_SWITCHING/);
  await workbench.act({ type: 'demo' });
  await workbench.act({ type: 'converse', actorId: 'alpha', text: 'Radio check?' });
  await settle();
  const reply = workbench.state().localModels.reply;
  assert.equal(reply.text, 'Radio check from msi'); assert.equal(reply.dispatchable, false);
  await workbench.act({ type: 'models_stop' });
  assert.equal(workbench.state().localModels.canSelectProvider, true);
  const reopened = await createWorkbench(options);
  assert.equal(reopened.state().settings.languageProvider, 'ollama-msi');
  assert.equal(reopened.state().localModels.language.state, 'STOPPED');
  await reopened.dispose();
  await workbench.act({ type: 'model_select', provider: 'ollama-local' });
  await workbench.act({ type: 'models_start' });
  await settle();
  assert.equal(pinned.starts, 0); assert.equal(hosts.local.starts, 1); assert.equal(speech.starts, 1);
});

test('changing host keeps the previous provider while cleanup is pending', async t => {
  const { workbench, pinned, hosts } = await fixture(t);
  await workbench.act({ type: 'models_start' });
  await settle();
  let finish;
  const blocked = new Promise(resolve => { finish = resolve; });
  const stop = pinned.stop.bind(pinned);
  pinned.stop = async () => { await blocked; await stop(); };
  const stopping = workbench.act({ type: 'models_stop' });
  try {
    await assert.rejects(workbench.act({ type: 'model_select', provider: 'ollama-msi' }), /STOP_ENGINES_BEFORE_SWITCHING/);
    assert.equal(hosts.msi, undefined);
  } finally { finish(); await stopping; }
  await workbench.act({ type: 'model_select', provider: 'ollama-msi' });
  assert.equal(hosts.msi.starts, 0);
});
