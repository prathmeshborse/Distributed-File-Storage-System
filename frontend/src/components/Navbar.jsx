import { Dot } from './ui.jsx';

export function Logo({ className = 'size-7' }) {
  return (
    <svg viewBox="0 0 28 28" className={className} aria-hidden="true">
      <rect width="28" height="28" rx="8" className="fill-blue-600" />
      {[7, 12.5, 18].map((y) =>
        [7, 12.5, 18].map((x) => (
          <rect
            key={`${x}-${y}`}
            x={x}
            y={y}
            width="3.5"
            height="3.5"
            rx="1"
            className={x === 12.5 && y === 12.5 ? 'fill-amber-300' : 'fill-white'}
          />
        ))
      )}
    </svg>
  );
}

// The cluster in one phrase, for the navbar and the footer.
// A node counts as online only if the Master sees it AND its process is running (when known).
export function clusterStatus({ nodes, procs, masterError }) {
  if (masterError && !nodes) return { tone: 'down', text: 'Master offline' };
  if (masterError) return { tone: 'down', text: 'Master stopped answering' };
  if (!nodes) return { tone: 'neutral', text: 'Connecting' };
  const stopped = new Set((procs ?? []).filter((p) => p.state !== 'running').map((p) => p.id));
  const online = nodes.filter((n) => n.status === 'alive' && !stopped.has(n.id)).length;
  if (online === nodes.length) return { tone: 'good', text: `All ${nodes.length} nodes online` };
  return { tone: 'warn', text: `${online} of ${nodes.length} nodes online` };
}

const LINKS = [
  { href: '#how-it-works', label: 'How it works' },
  { href: '#cluster', label: 'Cluster' },
  { href: '#files', label: 'Files' },
];

export default function Navbar({ status }) {
  return (
    <header className="sticky top-0 z-30 border-b border-slate-100 bg-white/80 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-6 px-4 sm:px-6 lg:px-8">
        <a
          href="#top"
          className="flex items-center gap-2.5 rounded-lg focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Logo />
          <span className="text-[15px] font-semibold tracking-tight text-slate-900">
            Distributed File Store
          </span>
        </a>

        <nav aria-label="Sections" className="hidden items-center gap-1 md:flex">
          {LINKS.map((l) => (
            <a
              key={l.href}
              href={l.href}
              className="rounded-lg px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
            >
              {l.label}
            </a>
          ))}
        </nav>

        <p
          role="status"
          className="ml-auto inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700"
        >
          <Dot tone={status.tone} />
          {status.text}
        </p>
      </div>
    </header>
  );
}
