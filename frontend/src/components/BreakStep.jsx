import { useState } from 'react';
import { runStopStartScenario } from '@dfs/client-core';
import { MASTER_URL, CONTROLLER_URL } from '../lib/api.js';
import { Card, Button, StepHeader } from './ui.jsx';
import { IconBolt, IconCheck, IconX, IconSpinner } from './icons.jsx';

// Step 2: stop a node by hand, or let the crash test do the whole thing and check the result.
export default function BreakStep({ busy, setBusy, onUploadEvent, note, controllerOnline }) {
  const [steps, setSteps] = useState([]);
  const [outcome, setOutcome] = useState(null);

  async function run() {
    setBusy('crash-test');
    setSteps([]);
    setOutcome(null);
    note('Crash test started', 'neutral');
    try {
      const r = await runStopStartScenario({
        masterUrl: MASTER_URL,
        controllerUrl: CONTROLLER_URL,
        onStep: (line) => {
          // "  3.3s  STOP node-2 (SIGKILL)"
          const [, at, text] = line.trim().match(/^([\d.]+)s\s+(.*)$/) ?? [null, '', line.trim()];
          setSteps((s) => [...s, { at, text: plainStep(text) }]);
          const m = text.match(/^(STOP|START) (node-\d+)/);
          if (m) {
            note(
              `Crash test ${m[1] === 'STOP' ? 'stopped' : 'started'} ${m[2]}`,
              m[1] === 'STOP' ? 'down' : 'good'
            );
          }
        },
        onUploadEvent: (e) => onUploadEvent(e, 'stop-start-scenario.bin'),
      });
      setOutcome(r);
      note(r.pass ? 'Crash test passed' : 'Crash test failed', r.pass ? 'good' : 'down');
    } catch (err) {
      setOutcome({ error: err.message });
      note(`Crash test could not run: ${err.message}`, 'down');
    } finally {
      setBusy(null);
    }
  }

  const passed = outcome?.checks?.filter((c) => c.pass).length;

  return (
    <Card className="space-y-4 p-5" aria-labelledby="step-break">
      <StepHeader n={2} title={<span id="step-break">Break a node</span>}>
        While the upload runs, press <strong className="font-semibold text-slate-700">Stop</strong> on any
        node in the cluster. Its copies fail, yet the upload still succeeds because each chunk needs only 2 of
        its 3 copies. Press <strong className="font-semibold text-slate-700">Start</strong> to bring it back.
      </StepHeader>

      <div className="flex items-center gap-3 text-xs text-slate-400" aria-hidden="true">
        <span className="h-px flex-1 bg-slate-100" />
        or let the app do it
        <span className="h-px flex-1 bg-slate-100" />
      </div>

      <div className="space-y-2">
        <Button
          variant="secondary"
          className="w-full"
          onClick={run}
          disabled={busy !== null || !controllerOnline}
        >
          {busy === 'crash-test' ? (
            <IconSpinner className="size-4" />
          ) : (
            <IconBolt className="size-4 text-amber-500" />
          )}
          {busy === 'crash-test' ? 'Running the crash test' : 'Run the crash test'}
        </Button>
        <p className="text-xs leading-relaxed text-slate-500">
          {controllerOnline
            ? 'Uploads a 60 MB test file slowly, crashes one node partway, restarts it, and checks 7 things.'
            : 'Needs the node controller. Run npm run nodes, then reload.'}
        </p>
      </div>

      {steps.length > 0 && (
        <ol
          className="max-h-44 space-y-1 overflow-y-auto rounded-xl bg-slate-50 p-3 text-xs"
          aria-live="polite"
        >
          {steps.map((s, i) => (
            <li key={i} className="grid grid-cols-[2.75rem_1fr] gap-2">
              <span className="text-right text-slate-400 tabular-nums">{s.at}s</span>
              <span className="text-slate-700">{s.text}</span>
            </li>
          ))}
        </ol>
      )}

      {outcome?.error && <p className="text-sm font-medium text-rose-700">{outcome.error}</p>}
      {outcome?.checks && (
        <div className="space-y-2">
          <p className={`text-sm font-semibold ${outcome.pass ? 'text-emerald-700' : 'text-rose-700'}`}>
            {outcome.pass ? 'Passed' : 'Failed'}: {passed} of {outcome.checks.length} checks
          </p>
          <ul className="space-y-1.5">
            {outcome.checks.map((c) => (
              <li key={c.name} className="flex gap-2 text-xs leading-relaxed text-slate-700">
                {c.pass ? (
                  <IconCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
                ) : (
                  <IconX className="mt-0.5 size-3.5 shrink-0 text-rose-600" />
                )}
                <span>
                  {sentence(c.name)}
                  <span className="text-slate-400"> {c.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// The scenario's log lines, in plainer words.
function plainStep(text) {
  return text
    .replace(/^STOP (node-\d+) \(SIGKILL\)/, 'Crashed $1')
    .replace(/^START (node-\d+)/, 'Restarted $1')
    .replace(
      /^plan received \(file [^)]+\); the node to crash will be (node-\d+)/,
      'Placement decided; $1 will be crashed'
    )
    .replace(
      /^uploading ([\d.]+) MiB \((\d+) chunks\), \d+ streams, \d+ ms slow motion/,
      'Uploading $1 MB ($2 chunks) slowly'
    )
    .replace(/^scenario PASSED$/, 'Done: everything checked out')
    .replace(/^scenario FAILED$/, 'Done: something did not check out')
    .replace(/^./, (c) => c.toUpperCase());
}
