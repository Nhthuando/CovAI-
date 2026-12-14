import fs from 'node:fs';
import { EXTERNAL_SERVICES, serviceForHost } from './externalServiceCatalog.service.js';
import { humanizeVendorToken, vendorTokenForEnvName, vendorTokenForHost } from '../utils/vendorToken.js';

export const readEgressLog = logPath => {
  if (!logPath) return [];
  let contents;
  try {
    contents = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[externalDependencyClassifier] Could not read the egress log:', error.code);
    return [];
  }
  const events = [];
  let warned = false;
  for (const line of contents.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event?.id === 'string' && Number.isFinite(event.t) &&
          ['start', 'end', 'error'].includes(event.event)) events.push(event);
    } catch (error) {
      if (!warned) console.warn('[externalDependencyClassifier] Skipping malformed egress log lines.');
      warned = true;
    }
  }
  return events;
};

const failureCategory = matches => {
  if (matches.some(({ end }) => end?.status === 401 || end?.status === 403)) return 'AUTH_REJECTED';
  if (matches.some(({ end, error }) => !end && !error)) return 'BACKEND_STOPPED_DURING_EXTERNAL_CALL';
  if (matches.some(({ error }) => error?.code != null)) return 'UNREACHABLE';
  if (matches.some(({ end }) => end?.status >= 500)) return 'PROVIDER_ERROR';
  return 'REQUEST_REJECTED';
};

const CATEGORY_TOKENS = {
  ai: ['ai', 'chat', 'llm', 'prompt', 'model', 'gemini', 'openai', 'anthropic', 'claude', 'gpt', 'summarize', 'assistant'],
  payments: ['payment', 'payments', 'pay', 'checkout', 'charge', 'card', 'stripe', 'payos', 'vnpay', 'billing', 'invoice'],
  email: ['email', 'mail', 'smtp', 'resend', 'sendgrid', 'postmark', 'newsletter'],
  sms: ['sms', 'otp', 'phone', 'twilio', 'vonage'],
  storage: ['upload', 'storage', 's3', 'cloudinary', 'bucket', 'media', 'avatar'],
  maps: ['map', 'maps', 'geocode', 'location', 'mapbox'],
  search: ['search', 'algolia', 'meilisearch', 'typesense'],
};

const extractServiceKeywords = (service) => {
  const words = new Set();
  const pushWords = (text) => {
    for (const token of String(text || '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)) {
      if (token.length >= 2 && !['src', 'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'api', 'env', 'key', 'secret', 'test', 'panel', 'page', 'service', 'controller', 'route', 'routes', 'client', 'server', 'json', 'package'].includes(token)) {
        words.add(token);
      }
    }
  };
  pushWords(service.id?.replace(/^env:/, ''));
  pushWords(service.label);
  for (const catWord of CATEGORY_TOKENS[service.category] || []) words.add(catWord);
  for (const v of service.variables || []) pushWords(v.name);
  for (const f of service.features || []) pushWords(f.path);
  for (const sf of service.sourceFiles || []) {
    const base = String(sf).split('/').pop() || '';
    if (!/^package\.json$/i.test(base)) pushWords(base.replace(/\.[^.]+$/, ''));
  }
  return [...words];
};

const classifyUnconfiguredServiceBlocks = ({
  report,
  credentialFailures,
  externalServices = [],
  feedback = [],
  candidateCode = '',
}) => {
  const unconfigured = (Array.isArray(externalServices) ? externalServices : [])
    .map((service) => {
      const unsetVars = (service?.variables || [])
        .filter((v) => v?.name && !['PRESENT', 'MANAGED'].includes(v.status))
        .map((v) => v.name);
      return unsetVars.length > 0
        ? { service, unsetVars, keywords: extractServiceKeywords(service) }
        : null;
    })
    .filter(Boolean);
  if (!unconfigured.length || !report?.suites) return;

  const snapshotByTitle = new Map();
  for (const item of Array.isArray(feedback) ? feedback : []) {
    if (item?.title && item?.pageSnapshot && !snapshotByTitle.has(item.title)) {
      snapshotByTitle.set(item.title, String(item.pageSnapshot));
    }
  }

  const visit = (suite, parentFile) => {
    const suiteFile = suite.file || parentFile;
    for (const spec of suite.specs || []) {
      if (credentialFailures.has(spec.title)) continue;
      for (const test of spec.tests || []) {
        const result = test.results?.at(-1);
        if (!result || result.status === 'passed' || result.status === 'skipped') continue;
        const apiFailureNotes = (result.annotations || [])
          .filter((a) => a?.type === 'api-failure' && a?.description)
          .map((a) => String(a.description));
        const errorText = [
          ...apiFailureNotes,
          result.error?.message,
          ...(result.errors || []).map((e) => e?.message),
        ].filter(Boolean).join('\n');
        if (!errorText || /strict mode violation/i.test(errorText)) continue;

        const pageSnapshot = snapshotByTitle.get(spec.title) || '';
        const isDisabledControlError =
          /element is not enabled|Expected:\s*enabled|Received:\s*disabled/i.test(errorText);
        const isUnconfiguredBadgeAssertion =
          /Received(?:\s+string)?:\s*["']?(?:[A-Za-z0-9_-]+\s+){0,2}(?:Key\s+Missing|Missing|Not\s+Configured|Unconfigured)\b/i.test(
            errorText,
          );
        const hasMissingKeySignal =
          isUnconfiguredBadgeAssertion ||
          /(?:\b[A-Za-z0-9_]*(?:api[_ -]?key|secret[_ -]?key|access[_ -]?token)\b|\b(?:stripe|gemini|openai|anthropic|resend|sendgrid|twilio|payos)\b)[^\n]{0,80}\b(?:missing|not configured|unconfigured|required|invalid api key)\b|\b(?:key|stripe|gemini|openai)\s+missing\b/i.test(
            `${errorText}\n${pageSnapshot}`,
          );
        const isPostDisabledTimeout =
          hasMissingKeySignal &&
          /Timeout \d+ms exceeded|toBeVisible\(\) failed/i.test(errorText) &&
          /\[disabled\]/i.test(pageSnapshot);
        const isUnconfiguredApiFailure =
          hasMissingKeySignal &&
          apiFailureNotes.some((note) => /\bHTTP (?:401|403|500|502|503)\b/i.test(note));

        if (
          !isDisabledControlError &&
          !isUnconfiguredBadgeAssertion &&
          !isPostDisabledTimeout &&
          !isUnconfiguredApiFailure
        ) {
          continue;
        }

        let scenarioSlice = '';
        if (candidateCode && spec.title) {
          const escaped = spec.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const match = new RegExp(`(?:test|it)\\s*\\(\\s*['"\`]${escaped}['"\`][\\s\\S]{0,2500}`).exec(candidateCode);
          if (match) scenarioSlice = match[0];
        }
        const haystack = `${spec.title}\n${errorText}\n${scenarioSlice}`.toLowerCase();

        let best = null;
        let bestScore = 0;
        for (const entry of unconfigured) {
          let score = 0;
          const idToken = String(entry.service.id || '').replace(/^env:/, '').toLowerCase();
          const labelToken = String(entry.service.label || '').toLowerCase();
          if (idToken && haystack.includes(idToken)) score += 5;
          if (labelToken && labelToken !== idToken && haystack.includes(labelToken)) score += 5;
          for (const kw of entry.keywords) {
            if (new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(haystack)) {
              score += 2;
            }
          }
          if (score > bestScore) {
            bestScore = score;
            best = entry;
          }
        }

        if (!best && unconfigured.length === 1 && isDisabledControlError) {
          best = unconfigured[0];
          bestScore = 1;
        }
        if (!best || bestScore <= 0) continue;

        const failure = {
          services: [{ id: best.service.id, label: best.service.label }],
          hosts: [],
          calls: [],
          variables: best.unsetVars,
          configured: false,
          reason: 'MISSING_ENV_KEY',
        };
        if (spec.file) credentialFailures.set(`${spec.file}::${spec.title}`, failure);
        if (suiteFile && suiteFile !== spec.file) credentialFailures.set(`${suiteFile}::${spec.title}`, failure);
        credentialFailures.set(spec.title, failure);
      }
    }
    for (const child of suite.suites || []) visit(child, suiteFile);
  };
  for (const suite of report.suites || []) visit(suite);
};

export const classifyExternalCalls = ({
  report,
  egressEvents = [],
  environment = [],
  externalServices = [],
  feedback = [],
  candidateCode = '',
}) => {
  const credentialFailures = new Map();
  const callFailures = new Map();
  const calls = new Map();
  for (const event of egressEvents) {
    if (!calls.has(event.id)) calls.set(event.id, {});
    const call = calls.get(event.id);
    if (event.event === 'start') call.start = event;
    if (event.event === 'end') call.end = event;
    if (event.event === 'error') call.error = event;
  }
  const failed = [...calls.values()].filter(({ start, end, error }) =>
    typeof start?.host === 'string' && (error || !end || end.status >= 400));
  if (!failed.length) {
    classifyUnconfiguredServiceBlocks({
      report,
      credentialFailures,
      externalServices,
      feedback,
      candidateCode,
    });
    return { credentialFailures, callFailures };
  }

  const visit = (suite, parentFile) => {
    const suiteFile = suite.file || parentFile;
    for (const spec of suite.specs || []) {
      for (const test of spec.tests || []) {
        const result = test.results?.at(-1);
        if (!result || result.status === 'passed') continue;
        const startTime = Date.parse(result.startTime);
        if (!Number.isFinite(startTime) || !Number.isFinite(result.duration)) continue;
        const matches = failed.filter(({ start }) =>
          start.t >= startTime - 500 && start.t <= startTime + result.duration + 2000);
        if (!matches.length) continue;
        const category = failureCategory(matches);
        const isAuthRejected = category === 'AUTH_REJECTED';
        const matchedCalls = new Map();
        for (const { start, end, error } of matches) {
          const call = { host: start.host, status: end?.status ?? null, code: error?.code ?? null };
          matchedCalls.set(JSON.stringify(call), call);
          if (matchedCalls.size === 5) break;
        }
        const hosts = [...new Set(matches.map(({ start }) => start.host))];
        const services = new Map();
        const variables = new Set();
        for (const host of hosts) {
          const service = serviceForHost(host);
          if (!service) {
            const token = vendorTokenForHost(host);
            if (token) {
              const id = `env:${token}`;
              services.set(id, { id, label: humanizeVendorToken(token), host });
              if (isAuthRejected) {
                for (const { name } of environment) {
                  if (vendorTokenForEnvName(name) === token) variables.add(name);
                }
              }
            } else {
              services.set(`host:${host}`, { id: `host:${host}`, label: host });
            }
            continue;
          }
          services.set(service.id, { id: service.id, label: service.label });
          if (!isAuthRejected) continue;
          const rows = environment.filter(row => row.provider?.id === service.id);
          for (const name of rows.length ? rows.map(row => row.name) : [service.primaryEnv]) variables.add(name);
        }
        const evidence = {
          services: [...services.values()],
          hosts,
          calls: [...matchedCalls.values()],
        };
        const failure = isAuthRejected ? {
          ...evidence,
          variables: [...variables],
          configured: environment.length
            ? [...variables].every(name => environment.some(row => row.name === name && row.status === 'PRESENT'))
            : null,
          reason: 'AUTH_REJECTED',
        } : { ...evidence, category };
        const failures = isAuthRejected ? credentialFailures : callFailures;
        if (spec.file) failures.set(`${spec.file}::${spec.title}`, failure);
        if (suiteFile && suiteFile !== spec.file) failures.set(`${suiteFile}::${spec.title}`, failure);
        failures.set(spec.title, failure);
      }
    }
    for (const child of suite.suites || []) visit(child, suiteFile);
  };
  for (const suite of report.suites || []) visit(suite);
  classifyUnconfiguredServiceBlocks({
    report,
    credentialFailures,
    externalServices,
    feedback,
    candidateCode,
  });
  return { credentialFailures, callFailures };
};

export const classifyExternalDependencies = options => classifyExternalCalls(options).credentialFailures;

export const collectExternalRequirements = entries => {
  const requirements = new Map();
  for (const [title, dependency] of entries) {
    for (const { id, label } of dependency.services) {
      if (!requirements.has(id)) requirements.set(id, { id, label, variables: new Set(), scenarios: [] });
      const requirement = requirements.get(id);
      requirement.scenarios.push(title);
      const catalog = EXTERNAL_SERVICES.find(service => service.id === id);
      for (const variable of dependency.variables) {
        if (catalog
          ? variable === catalog.primaryEnv || catalog.envPatterns.some(pattern => pattern.test(variable))
          : id.startsWith('env:') && vendorTokenForEnvName(variable) === id.slice(4)) {
          requirement.variables.add(variable);
        }
      }
    }
  }
  return [...requirements.values()].map(entry => ({ ...entry, variables: [...entry.variables] }));
};
