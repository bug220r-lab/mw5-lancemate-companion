import { createHash, randomInt, randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const fixtureUrl = new URL('../synthetic/matched-radio-host-cases.json', import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const duration = start => Math.round((performance.now() - start) * 100) / 100;
const schema = 'mw5-radio-host-comparison-v1';
const model = 'qwen3.5:4b-q4_K_M';

function selectTransport(host, requested = host === 'local' ? 'direct' : 'bridge') {
  if (!['local', 'msi'].includes(host) || !['bridge', 'direct'].includes(requested)) throw new Error('Invalid host or transport');
  if (requested === 'direct' && host !== 'local') throw new Error('Direct Ollama is available only on the local PC');
  return requested;
}

export async function loadWorkload() {
  const bytes = await readFile(fixtureUrl);
  const fixture = JSON.parse(bytes);
  const cases = fixture.cases.map(({ id, speakerId, question, facts, history, criteria }) => ({
    id, criteria,
    context: {classification: fixture.classification, speakerId, persona: fixture.persona, request: {text: question}, facts, history}
  }));
  return { sha256: hash(bytes), cases };
}

// The caller stops submitting work if its deadline wins. A client timeout alone
// cannot certify that a remote Ollama server has stopped calculating.
async function withinDeadline(operation, ms) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error('Comparison deadline exceeded'), { code: 'COMPARISON_DEADLINE' });
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => operation(controller.signal)), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function failure(error) {
  const message = String(error?.message || error);
  const code = error?.code ?? (/^[A-Z][A-Z0-9_]+$/.test(message) ? message : error?.name ?? 'ERROR');
  return {code: String(code), message};
}

function summarize(rows) {
  const timings = rows.filter(row => row.state === 'TEXT_RETURNED').map(row => row.wallMs).sort((a,b) => a-b);
  const quantile = q => timings.length ? timings[Math.ceil(timings.length * q) - 1] : null;
  return {
    planned: rows.length, attempted: rows.filter(row => row.attempt !== null).length, returned: timings.length,
    failed: rows.filter(row => row.state === 'FAILED').length, unattempted: rows.filter(row => row.state === 'NOT_RUN').length,
    completeTextMs: {method: 'nearest-rank, returned text only', p50: quantile(0.5), p95: quantile(0.95)},
    factualAccuracy: 'AWAITING_MANUAL_REVIEW', firstAudibleMs: null
  };
}

export async function runRadioComparison({host, transport = 'bridge', provider, workload, deadlineMs = 60000}) {
  const report = {
    schema, classification: 'OFFLINE_SYNTHETIC_TEXT_ONLY', startedUtc: new Date().toISOString(),
    host, transport: selectTransport(host, transport), model, workloadSha256: workload.sha256, deadlineMs,
    modelResidencyAtStart: 'UNKNOWN', initialStatus: provider.status(),
    startup: {}, shutdown: {},
    cases: workload.cases.map(test => ({
      id: test.id, reviewId: randomUUID(), contextSha256: hash(JSON.stringify(test.context)), attempt: null,
      state: 'NOT_RUN', wallMs: null, text: null, error: null
    }))
  };
  const started = performance.now();
  try {
    try {
      await withinDeadline(() => provider.start(), deadlineMs);
      const status = provider.status();
      if (status.state !== 'READY') {
        throw Object.assign(new Error('Provider startup returned without confirming READY'), {code: 'PROVIDER_NOT_READY'});
      }
      if (status.host !== host || status.modelId !== model || !/^[a-f0-9]{64}$/i.test(status.modelDigest || '')) {
        throw Object.assign(new Error('Provider did not confirm the selected host, model tag and digest'), {code: 'PROVIDER_IDENTITY_MISMATCH'});
      }
      report.startup = {state: 'READY', wallMs: duration(started), provider: status};
    } catch (error) {
      report.startup = {state: 'FAILED', wallMs: duration(started), error: failure(error), provider: provider.status()};
    }
    if (report.startup.state === 'READY') {
      for (const [index, test] of workload.cases.entries()) {
        const row = report.cases[index];
        row.attempt = index + 1;
        row.position = index === 0 ? 'FIRST_REQUEST_AFTER_PROVIDER_START' : 'SUBSEQUENT_REQUEST';
        row.startedUtc = new Date().toISOString();
        const start = performance.now();
        try {
          const text = await withinDeadline(signal => provider.generate(test.context, {signal}), deadlineMs);
          if (typeof text !== 'string' || !text.trim()) throw new Error('Empty or invalid model reply');
          row.text = text;
          row.state = 'TEXT_RETURNED';
        } catch (error) {
          row.state = 'FAILED';
          row.error = failure(error);
        } finally {
          row.wallMs = duration(start);
          row.provider = provider.status();
        }
        if (row.error?.code === 'COMPARISON_DEADLINE' || row.provider.state !== 'READY') break;
      }
    }
  } finally {
    const stop = performance.now();
    try {
      await withinDeadline(() => provider.stop(), deadlineMs);
      report.shutdown = {state: 'RETURNED', wallMs: duration(stop), provider: provider.status()};
    } catch (error) {
      report.shutdown = {state: 'FAILED', wallMs: duration(stop), error: failure(error)};
    }
  }
  report.finishedUtc = new Date().toISOString();
  report.summary = summarize(report.cases);
  return report;
}

export function makeBlindSheet(reports, workload) {
  // V1 receipts predating the transport option exclusively used the bridge.
  const routes = reports.map(report => report.host + '/' + selectTransport(report.host, report.transport ?? 'bridge'));
  if (reports.length < 2 || new Set(routes).size !== reports.length) {
    throw new Error('Supply one receipt per distinct host and transport');
  }
  const digests = reports.map(report => report.startup?.provider?.modelDigest).filter(Boolean);
  if (new Set(digests).size > 1) throw new Error('The model digests differ across the receipts');
  for (const report of reports) {
    if (report.schema !== schema || report.model !== model || report.workloadSha256 !== workload.sha256 ||
        report.deadlineMs !== reports[0].deadlineMs || report.cases?.length !== workload.cases.length ||
        !workload.cases.every((test, i) => report.cases[i].id === test.id &&
          report.cases[i].contextSha256 === hash(JSON.stringify(test.context)))) {
      throw new Error('Receipts must cover the same model tag, ordered workload and comparison deadline');
    }
    if (report.cases.some(row => row.state === 'TEXT_RETURNED') &&
        !/^[a-f0-9]{64}$/i.test(report.startup?.provider?.modelDigest || '')) {
      throw new Error('Missing model digest for a receipt containing generated replies');
    }
  }
  return {
    workloadSha256: workload.sha256,
    matchingDigestsVerified: digests.length === reports.length,
    instruction: 'Grade each whole reply for correct meaning, attribution, unsupported claims and natural radio wording. Mark missing replies unscored. Match review IDs to original receipts after grading.',
    cases: workload.cases.map((test, index) => {
      const samples = reports.map(report => {
        const {reviewId, state, text} = report.cases[index];
        return {reviewId, state, text, grade: null, rationale: ''};
      });
      for (let i = samples.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [samples[i], samples[j]] = [samples[j], samples[i]];
      }
      return {id: test.id, context: test.context, criteria: test.criteria, samples};
    })
  };
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    host: {type: 'string'}, transport: {type: 'string'}, output: {type: 'string'}, blind: {type: 'boolean'}, help: {type: 'boolean'}
  }});
  if (values.help) {
    console.log('node Compare-RadioHosts.mjs --host local|msi [--transport bridge|direct] [--output new.json]\nDefaults to direct loopback on local, INTERLINKED bridge on msi. Only local supports direct.\nnode Compare-RadioHosts.mjs --blind receipt1.json receipt2.json [receipt3.json] [--output new-review.json]');
    return;
  }
  if (values.blind ? values.host || values.transport || positionals.length < 2 || positionals.length > 3 : !['local','msi'].includes(values.host) || positionals.length) {
    throw new Error('Choose --host local|msi, or --blind followed by two or three receipt paths. See --help.');
  }
  const transport = values.blind ? null : selectTransport(values.host, values.transport);
  const workload = await loadWorkload();
  const out = values.output ? await open(values.output, 'wx') : null;
  try {
    let result;
    if (values.blind) {
      const reports = await Promise.all(positionals.map(async path => JSON.parse(await readFile(path, 'utf8'))));
      result = makeBlindSheet(reports, workload);
    } else {
      let provider;
      if (transport === 'direct') {
        const {createDirectOllamaLanguageModel} = await import('../companion/direct-ollama-language-model.mjs');
        provider = createDirectOllamaLanguageModel();
      } else {
        const {createOllamaLanguageModel} = await import('../companion/ollama-language-model.mjs');
        provider = createOllamaLanguageModel({host: values.host});
      }
      result = await runRadioComparison({host: values.host, transport, provider, workload});
      if (result.summary.returned !== result.summary.planned || result.shutdown.state === 'FAILED') process.exitCode = 1;
    }
    const json = JSON.stringify(result, null, 2) + '\n';
    if (out) await out.writeFile(json, 'utf8');
    else process.stdout.write(json);
  } finally {
    await out?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
