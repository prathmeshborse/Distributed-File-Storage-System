import { useState } from 'react';
import { runStopStartScenario } from '@dfs/client-core';
import { MASTER_URL, CONTROLLER_URL } from '../lib/api.js';

// The same test as `npm run e2e:stop-start`, run from the page so the grid shows every step.
export default function CrashTest({ busy, setBusy, onUploadEvent, note }) {
  const [steps, setSteps] = useState([]);
  const [outcome, setOutcome] = useState(null); // { pass, checks } or { error }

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
          // line looks like "  3.3s  STOP node-2 (SIGKILL)"
          const [, at, text] = line.trim().match(/^([\d.]+)s\s+(.*)$/) ?? [null, '', line.trim()];
          setSteps((s) => [...s, { at, text }]);
          const m = text.match(/^(STOP|START) (node-\d+)/);
          if (m)
            note(
              `Crash test ${m[1] === 'STOP' ? 'stopped' : 'started'} ${m[2]}`,
              m[1] === 'STOP' ? 'down' : 'up'
            );
        },
        onUploadEvent: (e) => onUploadEvent(e, 'stop-start-scenario.bin'),
      });
      setOutcome({ pass: r.pass, checks: r.checks });
      note(r.pass ? 'Crash test passed' : 'Crash test failed', r.pass ? 'up' : 'down');
    } catch (err) {
      setOutcome({ error: err.message });
      note(`Crash test could not run: ${err.message}`, 'down');
    } finally {
      setBusy(null);
    }
  }

  const passed = outcome?.checks?.filter((c) => c.pass).length;

  return (
    <section className="panel" aria-labelledby="crash-title">
      <h2 id="crash-title">Crash test</h2>
      <p className="help">
        Uploads a 60 MB test file slowly, kills one node partway through, restarts it, then checks that the
        upload held, the copies were repaired and the file reads back intact.
      </p>
      <button type="button" className="btn btn-primary" onClick={run} disabled={busy !== null}>
        {busy === 'crash-test' ? 'Running' : 'Run crash test'}
      </button>

      {steps.length > 0 && (
        <ol className="steps" aria-live="polite">
          {steps.map((s, i) => (
            <li key={i}>
              <span className="step-at">{s.at}s</span>
              {s.text}
            </li>
          ))}
        </ol>
      )}

      {outcome?.error && <p className="result text-down">{outcome.error}</p>}
      {outcome?.checks && (
        <div className="checks">
          <p className={`result text-${outcome.pass ? 'up' : 'down'}`}>
            {outcome.pass ? 'Passed' : 'Failed'}: {passed} of {outcome.checks.length} checks
          </p>
          <ul>
            {outcome.checks.map((c) => (
              <li key={c.name} className={c.pass ? 'check-pass' : 'check-fail'}>
                <span className="check-mark" aria-hidden="true">
                  {c.pass ? '✓' : '✕'}
                </span>
                <span>
                  {c.name}
                  <span className="muted"> {c.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
