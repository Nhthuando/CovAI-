import { describe, it, expect } from '@jest/globals';
import { classifyExternalCalls, classifyExternalDependencies, collectExternalRequirements } from '../services/externalDependencyClassifier.service.js';

const t = Date.parse('2026-01-01T00:00:00.000Z');
const stripeStart = { id: 'call-1', t, event: 'start', host: 'api.stripe.com', method: 'POST' };
const classificationInput = (status, egressEvents, environment) => ({
  egressEvents,
  environment,
  report: {
    suites: [{
      suites: [{
        specs: [{
          file: 'checkout.spec.js',
          title: 'checkout',
          tests: [{ results: [{ status, startTime: new Date(t).toISOString(), duration: 100 }] }],
        }],
      }],
    }],
  },
});
const classify = (...args) => classifyExternalDependencies(classificationInput(...args));

describe('external dependency classifier', () => {
  it('labels a Stripe 401 as a credential failure with unknown configuration', () => {
    const end = { id: stripeStart.id, t: t + 20, event: 'end', status: 401 };
    const input = classificationInput('failed', [stripeStart, end]);
    const { credentialFailures, callFailures } = classifyExternalCalls(input);
    const dependency = {
      services: [{ id: 'stripe', label: 'Stripe' }],
      hosts: ['api.stripe.com'],
      calls: [{ host: 'api.stripe.com', status: 401, code: null }],
      variables: ['STRIPE_SECRET_KEY'],
      configured: null,
      reason: 'AUTH_REJECTED',
    };
    expect(credentialFailures.get('checkout')).toEqual(dependency);
    expect(credentialFailures.get('checkout.spec.js::checkout')).toEqual(dependency);
    expect(callFailures.size).toBe(0);
  });

  it.each([
    ['REQUEST_REJECTED', { event: 'end', status: 400 }, 400, null],
    ['PROVIDER_ERROR', { event: 'end', status: 503 }, 503, null],
    ['UNREACHABLE', { event: 'error', code: 'ECONNRESET' }, null, 'ECONNRESET'],
    ['BACKEND_STOPPED_DURING_EXTERNAL_CALL', null, null, null],
  ])('records %s as a call failure', (category, terminalEvent, status, code) => {
    const events = [stripeStart];
    if (terminalEvent) events.push({ id: stripeStart.id, t: t + 20, ...terminalEvent });
    const input = classificationInput('failed', events);
    const { credentialFailures, callFailures } = classifyExternalCalls(input);
    const failure = {
      services: [{ id: 'stripe', label: 'Stripe' }],
      hosts: ['api.stripe.com'],
      calls: [{ host: 'api.stripe.com', status, code }],
      category,
    };
    expect(credentialFailures.size).toBe(0);
    expect(classifyExternalDependencies(input).size).toBe(0);
    expect(callFailures.get('checkout')).toEqual(failure);
    expect(callFailures.get('checkout.spec.js::checkout')).toEqual(failure);
  });

  it.each([
    ['api-merchant.payos.vn', 'env:PAYOS', 'Payos', 'PAYOS_API_KEY'],
    ['api.ghn.com.vn', 'env:GHN', 'GHN', 'GHN_TOKEN'],
  ])('infers a provider for %s', (host, id, label, name) => {
    const start = { ...stripeStart, host };
    const end = { id: start.id, t: t + 20, event: 'end', status: 401 };
    const dependency = classify('failed', [start, end], [
      { name, provider: null, status: 'MISSING' },
      { name: 'PORT', provider: null, status: 'PRESENT' },
    ]).get('checkout');

    expect(dependency).toMatchObject({ services: [{ id, label, host }], variables: [name], configured: false });
    expect(collectExternalRequirements([['checkout', dependency]])).toEqual([
      { id, label, variables: [name], scenarios: ['checkout'] },
    ]);
  });

  it('ignores successful calls in a failed test', () => {
    expect(classify('failed', [stripeStart, { id: stripeStart.id, t: t + 20, event: 'end', status: 200 }]).size).toBe(0);
  });

  it('ignores failed calls in a passed test', () => {
    expect(classify('passed', [stripeStart, { id: stripeStart.id, t: t + 20, event: 'end', status: 401 }]).size).toBe(0);
  });

  it('classifies UI controls disabled due to unconfigured external service keys without misclassifying unrelated UI errors', () => {
    const externalServices = [
      {
        id: 'gemini',
        label: 'Gemini',
        category: 'ai',
        status: 'NEEDS_CONFIG',
        variables: [{ name: 'GEMINI_API_KEY', status: 'MAY_BE_NEEDED', envFile: 'server/.env.test' }],
        sourceFiles: ['server/src/services/ai.service.js', 'client/src/sandbox/AiChatPanel.jsx'],
      },
      {
        id: 'stripe',
        label: 'Stripe',
        category: 'payments',
        status: 'NEEDS_CONFIG',
        variables: [{ name: 'STRIPE_SECRET_KEY', status: 'MAY_BE_NEEDED', envFile: 'server/.env.test' }],
        sourceFiles: ['server/src/services/sandbox.service.js', 'client/src/sandbox/PaymentPanel.jsx'],
      },
    ];
    const report = {
      suites: [{
        specs: [
          {
            file: 'sandbox.spec.mjs',
            title: 'AiChatPanel send sends message and displays response',
            tests: [{
              results: [{
                status: 'timedOut',
                startTime: new Date(t).toISOString(),
                duration: 5000,
                errors: [{ message: 'TimeoutError: locator.fill: Timeout 5000ms exceeded.\n  - waiting for getByTestId(\'chat-input\')\n  - element is not enabled' }],
              }],
            }],
          },
          {
            file: 'sandbox.spec.mjs',
            title: 'PaymentPanel create checkout session',
            tests: [{
              results: [{
                status: 'timedOut',
                startTime: new Date(t).toISOString(),
                duration: 5000,
                errors: [{ message: 'TimeoutError: locator.click: Timeout 5000ms exceeded.\n  - waiting for getByTestId(\'stripe-checkout-btn\')\n  - element is not enabled' }],
              }],
            }],
          },
          {
            file: 'sandbox.spec.mjs',
            title: 'PaymentPanel dismiss return banner clears banner',
            tests: [{
              results: [{
                status: 'failed',
                startTime: new Date(t).toISOString(),
                duration: 120,
                errors: [{ message: 'Error: strict mode violation: getByRole(\'button\', { name: \'Clear\' }) resolved to 2 elements' }],
              }],
            }],
          },
        ],
      }],
    };
    const deps = classifyExternalDependencies({ report, egressEvents: [], externalServices });
    expect(deps.get('AiChatPanel send sends message and displays response')).toMatchObject({
      services: [{ id: 'gemini', label: 'Gemini' }],
      variables: ['GEMINI_API_KEY'],
      configured: false,
      reason: 'MISSING_ENV_KEY',
    });
    expect(deps.get('PaymentPanel create checkout session')).toMatchObject({
      services: [{ id: 'stripe', label: 'Stripe' }],
      variables: ['STRIPE_SECRET_KEY'],
      configured: false,
      reason: 'MISSING_ENV_KEY',
    });
    expect(deps.has('PaymentPanel dismiss return banner clears banner')).toBe(false);
    expect(collectExternalRequirements([...deps.entries()].filter(([k]) => !k.includes('::')))).toEqual([
      { id: 'gemini', label: 'Gemini', variables: ['GEMINI_API_KEY'], scenarios: ['AiChatPanel send sends message and displays response'] },
      { id: 'stripe', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'], scenarios: ['PaymentPanel create checkout session'] },
    ]);
  });

  test('classifies backend API 500 failures carrying missing external key messages without excusing unrelated 500 errors', () => {
    const t = Date.UTC(2026, 4, 1, 10, 0, 0);
    const externalServices = [
      {
        id: 'gemini',
        label: 'Gemini',
        category: 'ai',
        status: 'NEEDS_CONFIG',
        variables: [{ name: 'GEMINI_API_KEY', status: 'MISSING' }],
        features: [{ method: 'POST', path: '/summarize' }],
        sourceFiles: ['server/src/services/ai.service.js'],
      },
    ];
    const report = {
      suites: [{
        file: 'api.spec.mjs',
        specs: [
          {
            file: 'api.spec.mjs',
            title: 'Backend endpoint POST /summarize processes a valid request',
            tests: [{
              results: [{
                status: 'failed',
                startTime: new Date(t).toISOString(),
                duration: 180,
                annotations: [{
                  type: 'api-failure',
                  description: 'POST /summarize: HTTP 500 — {"error":"Summarization failed.","details":"GEMINI_API_KEY is not configured in environment variables."}',
                }],
                errors: [{ message: 'Error: expect(received).toBe(expected)\nExpected: 200\nReceived: 500' }],
              }],
            }],
          },
          {
            file: 'api.spec.mjs',
            title: 'Backend endpoint POST /api/events processes a valid request',
            tests: [{
              results: [{
                status: 'failed',
                startTime: new Date(t).toISOString(),
                duration: 95,
                annotations: [{
                  type: 'api-failure',
                  description: 'POST /api/events: HTTP 500 — {"error":"Foreign key constraint violated"}',
                }],
                errors: [{ message: 'Error: expect(received).toBe(expected)\nExpected: 201\nReceived: 500' }],
              }],
            }],
          },
        ],
      }],
    };
    const deps = classifyExternalDependencies({ report, egressEvents: [], externalServices });
    expect(deps.get('Backend endpoint POST /summarize processes a valid request')).toMatchObject({
      services: [{ id: 'gemini', label: 'Gemini' }],
      variables: ['GEMINI_API_KEY'],
      configured: false,
      reason: 'MISSING_ENV_KEY',
    });
    expect(deps.has('Backend endpoint POST /api/events processes a valid request')).toBe(false);
  });
});
