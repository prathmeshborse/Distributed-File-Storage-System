import { Dot } from './ui.jsx';

export default function Footer({ status, controllerOnline }) {
  return (
    <footer className="border-t border-slate-100 bg-white">
      <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-6 text-sm text-slate-500 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <p>A local learning project: one Master, five storage nodes, three copies of everything.</p>
        <div className="flex flex-wrap gap-2">
          <span className="inline-flex items-center gap-2 rounded-full bg-slate-50 px-3 py-1 text-xs font-medium text-slate-600 ring-1 ring-slate-100">
            <Dot tone={status.tone} />
            {status.text}
          </span>
          <span className="inline-flex items-center gap-2 rounded-full bg-slate-50 px-3 py-1 text-xs font-medium text-slate-600 ring-1 ring-slate-100">
            <Dot tone={controllerOnline ? 'good' : 'warn'} />
            {controllerOnline ? 'Node controller online' : 'Node controller offline'}
          </span>
        </div>
      </div>
    </footer>
  );
}
