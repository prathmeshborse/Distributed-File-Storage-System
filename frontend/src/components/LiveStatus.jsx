import { PHASES } from '../lib/story.js';
import { Card } from './ui.jsx';
import { IconSpinner, IconCheck, IconAlert, IconInfo, IconPower } from './icons.jsx';

const TONE_ICON = {
  busy: { icon: IconSpinner, box: 'bg-blue-50 text-blue-600' },
  good: { icon: IconCheck, box: 'bg-emerald-50 text-emerald-600' },
  warn: { icon: IconAlert, box: 'bg-amber-50 text-amber-600' },
  down: { icon: IconAlert, box: 'bg-rose-50 text-rose-600' },
  neutral: { icon: IconInfo, box: 'bg-slate-100 text-slate-500' },
};

const ALERT_STYLE = {
  warn: 'border-amber-200 bg-amber-50 text-amber-900',
  down: 'border-rose-200 bg-rose-50 text-rose-900',
};

// The sentence that explains what the system is doing right now, plus where the file is in its journey.
export default function LiveStatus({ story }) {
  const { icon: Icon, box } = TONE_ICON[story.tone];
  const current = PHASES.findIndex((p) => p.id === story.phase);

  return (
    <Card className="p-5 sm:p-6" aria-live="polite" aria-labelledby="now-title">
      <div className="flex items-start gap-4">
        <span className={`flex size-11 shrink-0 items-center justify-center rounded-xl ${box}`}>
          <Icon className="size-6" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-500">Happening now</p>
          <h2 id="now-title" className="mt-0.5 text-lg font-semibold text-slate-900 sm:text-xl">
            {story.title}
          </h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-slate-600 sm:text-[15px]">
            {story.detail}
          </p>
        </div>
      </div>

      <ol className="mt-6 flex items-center" aria-label="Progress">
        {PHASES.map((p, i) => {
          const done = current >= 0 && (i < current || (p.id === 'safe' && i === current));
          const active = i === current && p.id !== 'safe';
          return (
            <li key={p.id} className="flex flex-1 items-center last:flex-none">
              <div className="flex flex-col items-center gap-1.5">
                <span
                  className={`flex size-6 items-center justify-center rounded-full text-[11px] font-semibold transition-colors ${
                    done
                      ? 'bg-blue-600 text-white'
                      : active
                        ? 'bg-blue-600 text-white ring-4 ring-blue-100'
                        : 'bg-slate-100 text-slate-400'
                  }`}
                  aria-current={active ? 'step' : undefined}
                >
                  {done ? <IconCheck className="size-3.5" /> : i + 1}
                </span>
                <span
                  className={`whitespace-nowrap text-xs font-medium ${
                    done || active ? 'text-slate-900' : 'text-slate-400'
                  }`}
                >
                  {p.label}
                </span>
              </div>
              {i < PHASES.length - 1 && (
                <span
                  aria-hidden="true"
                  className={`mx-2 mb-5 h-0.5 flex-1 rounded-full ${done ? 'bg-blue-600' : 'bg-slate-100'}`}
                />
              )}
            </li>
          );
        })}
      </ol>

      {story.alerts.length > 0 && (
        <ul className="mt-5 space-y-2">
          {story.alerts.map((a) => (
            <li
              key={a.nodeId}
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm ${ALERT_STYLE[a.tone]}`}
            >
              <IconPower className="mt-0.5 size-4 shrink-0" />
              {a.text}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
