import { clock } from '../lib/format.js';
import { Card, StepHeader } from './ui.jsx';
import { IconCheck, IconPower, IconShield, IconUpload, IconAlert, IconInfo } from './icons.jsx';

const TONES = {
  down: { icon: IconPower, box: 'bg-rose-50 text-rose-600' },
  good: { icon: IconCheck, box: 'bg-emerald-50 text-emerald-600' },
  repair: { icon: IconShield, box: 'bg-amber-50 text-amber-600' },
  upload: { icon: IconUpload, box: 'bg-blue-50 text-blue-600' },
  warn: { icon: IconAlert, box: 'bg-amber-50 text-amber-600' },
  neutral: { icon: IconInfo, box: 'bg-slate-100 text-slate-500' },
};

// One Master event as a plain sentence.
function describe(e, delayFor) {
  switch (e.type) {
    case 'node.dead': {
      const d = delayFor(e.nodeId, e.at);
      return {
        tone: 'down',
        text: `The Master marked ${e.nodeId} offline`,
        detail: d !== null ? `${d} s after it crashed: its heartbeats stopped` : 'its heartbeats stopped',
      };
    }
    case 'node.alive':
      return { tone: 'good', text: `${e.nodeId} is back online`, detail: 'its heartbeats arrive again' };
    case 'upload.started':
      return { tone: 'upload', text: `Uploading ${e.filename}`, detail: `${e.totalChunks} chunks` };
    case 'upload.completed':
      return {
        tone: e.underReplicatedChunks ? 'warn' : 'good',
        text: `${e.filename} saved`,
        detail: e.underReplicatedChunks
          ? `${e.underReplicatedChunks} chunk${e.underReplicatedChunks === 1 ? '' : 's'} missing a copy`
          : 'every copy in place',
      };
    case 'upload.rejected':
      return { tone: 'down', text: `${e.filename} not saved`, detail: 'some chunks got fewer than 2 copies' };
    case 'repair.copied':
      return {
        tone: 'repair',
        text: `Repaired chunk ${e.chunkIndex}`,
        detail: `copied from ${e.from} to ${e.to}`,
      };
    case 'repair.failed':
      return {
        tone: 'warn',
        text: `Copy of chunk ${e.chunkIndex} to ${e.to} failed`,
        detail: 'the Master will try another node',
      };
    default:
      return { tone: 'neutral', text: e.type, detail: '' };
  }
}

// Step 3: the story of what happened, newest first.
export default function HealStep({ events, local }) {
  const crashes = local.filter((l) => /(stopped) node-\d+$/.test(l.text));
  const delayFor = (nodeId, at) => {
    const c = crashes.filter((l) => l.text.endsWith(nodeId) && l.at <= at).pop();
    return c ? Math.round((new Date(at) - new Date(c.at)) / 1000) : null;
  };

  const items = [
    ...events.map((e) => ({ key: `m${e.id}`, at: e.at, ...describe(e, delayFor) })),
    ...local.map((l, i) => ({
      key: `l${i}`,
      at: l.at,
      tone: l.tone,
      text: l.text,
      detail: 'from this page',
    })),
  ]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, 60);

  return (
    <Card className="space-y-4 p-5" aria-labelledby="step-heal">
      <StepHeader n={3} title={<span id="step-heal">Watch it heal</span>}>
        The Master notices the silent node, then copies its chunks to other nodes. Repaired copies turn amber
        in the cluster.
      </StepHeader>

      {items.length === 0 ? (
        <p className="rounded-xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
          Uploads, crashes and repairs are listed here as they happen.
        </p>
      ) : (
        <ol className="-mx-1 max-h-[360px] space-y-0.5 overflow-y-auto" aria-live="polite">
          {items.map((it) => {
            const { icon: Icon, box } = TONES[it.tone] ?? TONES.neutral;
            return (
              <li key={it.key} className="flex gap-3 rounded-lg px-1 py-2">
                <span className={`flex size-7 shrink-0 items-center justify-center rounded-lg ${box}`}>
                  <Icon className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-slate-900">{it.text}</p>
                  {it.detail && <p className="text-xs text-slate-500">{it.detail}</p>}
                </div>
                <time dateTime={it.at} className="shrink-0 pt-0.5 text-xs text-slate-400 tabular-nums">
                  {clock(it.at)}
                </time>
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
