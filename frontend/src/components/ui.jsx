// Shared building blocks. Class names are written out in full so Tailwind can find them.

export function Card({ as: Tag = 'section', className = '', children, ...rest }) {
  return (
    <Tag className={`rounded-2xl border border-slate-100 bg-white shadow-sm ${className}`} {...rest}>
      {children}
    </Tag>
  );
}

const BUTTON_BASE =
  'inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition-all active:scale-[0.98] ' +
  'disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-blue-600 cursor-pointer';

const BUTTON_VARIANTS = {
  primary: 'bg-blue-600 text-white shadow-sm hover:bg-blue-700',
  secondary: 'border border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50',
  stop: 'border border-slate-200 bg-white text-slate-700 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700',
  start: 'border border-blue-200 bg-white text-blue-700 hover:bg-blue-50',
};

const BUTTON_SIZES = {
  md: 'px-4 py-2.5 text-sm',
  sm: 'px-3 py-1.5 text-[13px]',
};

export function Button({ variant = 'primary', size = 'md', className = '', type = 'button', ...rest }) {
  return (
    <button
      type={type}
      className={`${BUTTON_BASE} ${BUTTON_VARIANTS[variant]} ${BUTTON_SIZES[size]} ${className}`}
      {...rest}
    />
  );
}

const BADGE_TONES = {
  good: 'bg-emerald-50 text-emerald-700 ring-emerald-600/15',
  warn: 'bg-amber-50 text-amber-800 ring-amber-600/20',
  down: 'bg-rose-50 text-rose-700 ring-rose-600/15',
  busy: 'bg-blue-50 text-blue-700 ring-blue-600/15',
  neutral: 'bg-slate-100 text-slate-600 ring-slate-500/10',
};

export function Badge({ tone = 'neutral', dot = false, children, className = '' }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${BADGE_TONES[tone]} ${className}`}
    >
      {dot && <Dot tone={tone} />}
      {children}
    </span>
  );
}

const DOT_TONES = {
  good: 'bg-emerald-500',
  warn: 'bg-amber-500',
  down: 'bg-rose-500',
  busy: 'bg-blue-600',
  repair: 'bg-amber-400',
  neutral: 'bg-slate-300',
};

export function Dot({ tone = 'neutral', className = '' }) {
  return <span className={`inline-block size-2 shrink-0 rounded-full ${DOT_TONES[tone]} ${className}`} />;
}

// "1  Upload a file" heading for the numbered steps on the right.
export function StepHeader({ n, title, children }) {
  return (
    <div className="flex gap-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-blue-600 text-sm font-semibold text-white">
        {n}
      </span>
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-slate-900">{title}</h2>
        {children && <p className="mt-1 text-sm leading-relaxed text-slate-500">{children}</p>}
      </div>
    </div>
  );
}
