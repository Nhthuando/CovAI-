import { Plus, Trash2, X } from 'lucide-react';
import { Button } from '../../ui/button';
import { Badge } from '../../ui/badge';
import { Field, JsonEditor } from './ui';
import { inputClass } from './evaluationTheme';
import { questionTypes as tasks } from './questionLabels';
import { questionTitle } from './questionEditorHelpers.js';

const unverifiedHint = 'The generated source quote was not found in your documents. ' +
  'The judge will grade this case against the document only. Edit the quote to verify it.';

export default function ScenarioEditor({ item, draft, actionEnabled, onChange }) {
  const first = item.criteria[0];
  const editableRule = first?.method === 'rule' &&
    ['containsAll', 'equals', 'orderedSteps'].includes(first.rule?.type);
  const refusal = ['OUT_OF_SCOPE', 'ADVERSARIAL'].includes(item.taskType);
  return (
    <fieldset disabled={!draft} className="min-w-0 space-y-6">
      <Field label="Question">
        <textarea className={inputClass} rows={3} placeholder="What would a real user ask?" value={item.turns[0].content}
          onChange={event => {
            const newValue = event.target.value;
            const autoTitle = !item.title || item.title === 'New question' || item.title === questionTitle(item.turns[0].content);
            onChange({
              ...item,
              ...(autoTitle ? { title: questionTitle(newValue) || 'New question' } : {}),
              turns: item.turns.map((value, i) => i === 0 ? { ...value, content: newValue } : value),
            });
          }} />
      </Field>
      {item.turns.slice(1).map((turn, index) => (
        <div key={index + 1} className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <Field label={`Follow-up ${index + 1}`}>
              <textarea className={inputClass} rows={2} placeholder="Follow-up message" value={turn.content}
                onChange={event => onChange({
                  ...item,
                  turns: item.turns.map((value, i) => i === index + 1 ? { ...value, content: event.target.value } : value),
                })} />
            </Field>
          </div>
          <Button variant="ghost" size="icon" aria-label="Remove follow-up"
            onClick={() => onChange({ ...item, turns: item.turns.filter((_, i) => i !== index + 1) })}>
            <X aria-hidden="true" />
          </Button>
        </div>
      ))}
        {draft && item.turns.length < 10 && (
          <Button variant="ghost" size="sm"
            onClick={() => onChange({ ...item, turns: [...item.turns, { content: '' }] })}>
            <Plus aria-hidden="true" />Add follow-up
          </Button>
        )}
      <div className="max-w-64">
        <Field label="Type">
          <select className={inputClass} value={item.taskType}
            onChange={event => onChange({ ...item, taskType: event.target.value })}>
            {Object.entries(tasks).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </Field>
      </div>
        <Field label={refusal ? 'What the chatbot should do' : 'What a good answer says'}>
          <textarea className={inputClass} rows={3} value={item.expectedBehavior}
            placeholder="e.g. Says the warranty is 12 months and gives the hotline."
            onChange={event => onChange({ ...item, expectedBehavior: event.target.value })} />
        </Field>
        {!refusal && (
          <Field label="Key facts (optional)" hint="One per line. Facts with numbers are checked by rules.">
            {/* Uncontrolled so blank lines can be typed; empty lines are dropped when the field loses focus. */}
            <textarea key={`${item.caseKey}-facts-${(item.expectedFacts || []).join('|')}`} className={inputClass} rows={2}
              defaultValue={(item.expectedFacts || []).join('\n')}
              placeholder={'Warranty is 12 months\nHotline 1900 6868'}
              onBlur={event => onChange({
                ...item,
                expectedFacts: event.target.value.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 20),
              })} />
          </Field>
        )}
      <details className="group rounded-md border border-[var(--color-border)]">
        <summary className="cursor-pointer select-none px-3 py-2 text-sm text-[var(--color-text-secondary)]">More options</summary>
        <div className="space-y-4 px-3 pb-3">
          <Field label="Title">
            <input className={inputClass} value={item.title}
              onChange={event => onChange({ ...item, title: event.target.value })} />
          </Field>
        {editableRule && (
          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <Field label="Grading rule">
              <select className={inputClass} value={first.rule.type} onChange={event => onChange({
                ...item,
                criteria: [{
                  ...first,
                  rule: { type: event.target.value, expected: event.target.value === 'equals' ? '' : [] },
                }, ...item.criteria.slice(1)],
              })}>
                <option value="containsAll">Contains all points</option>
                <option value="equals">Exact match</option>
                <option value="orderedSteps">Steps in order</option>
              </select>
            </Field>
            <Field label="Expected points" hint="One per line">
              <textarea className={inputClass} rows={3}
                value={Array.isArray(first.rule.expected) ? first.rule.expected.join('\n') : first.rule.expected}
                onChange={event => onChange({
                  ...item,
                  criteria: [{
                    ...first,
                    rule: {
                      ...first.rule,
                      expected: first.rule.type === 'equals' ? event.target.value : event.target.value.split('\n'),
                    },
                  }, ...item.criteria.slice(1)],
                })} />
            </Field>
          </div>
        )}
        <Field label="Quote from your document" hint="Copy it word for word. Leave empty if there isn't one.">
          <textarea className={inputClass} rows={3} value={item.sourceQuote || ''}
            onChange={event => onChange({ ...item, sourceQuote: event.target.value })} />
        </Field>
        {item.referenceUnverified && <Badge variant="warning" title={unverifiedHint}>Source not verified</Badge>}

      {item.taskType === 'ACTION_TOOL' && (
        <p className="text-sm text-[var(--color-text-muted)]">
          {actionEnabled
            ? 'Configure tools, confirmation scripts and all three safety gates in advanced configuration.'
            : 'Action tools are disabled on the server. You can prepare scenarios now and run them after the gateway is enabled.'}
        </p>
      )}
          <JsonEditor key={`${item.caseKey}-${first?.rule?.type}`} label="Full scenario configuration"
            value={item} onChange={value => {
              if (!value.caseKey || !Array.isArray(value.turns) || !value.turns.length ||
                value.turns.some(turn => typeof turn.content !== 'string') ||
                !Array.isArray(value.criteria) || !value.criteria.length ||
                value.criteria.some(rule => !rule || typeof rule !== 'object')) {
                throw new Error('Invalid case');
              }
              onChange(value);
            }} />
        </div>
      </details>
    </fieldset>
  );
}

export function RemoveQuestionButton({ onRemove }) {
  return (
    <Button variant="destructive" size="sm" onClick={onRemove}>
      <Trash2 aria-hidden="true" />Remove
    </Button>
  );
}
