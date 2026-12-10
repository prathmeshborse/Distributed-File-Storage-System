import { IconSplit, IconCopy, IconShield } from './icons.jsx';

// The idea in three steps, before anything is touched.
export default function Intro({ replicas = 3, quorum = 2 }) {
  const steps = [
    {
      icon: IconSplit,
      title: 'Split',
      text: 'Your file is cut into 5 MB chunks. Each chunk gets a fingerprint, so a damaged copy is always caught.',
    },
    {
      icon: IconCopy,
      title: 'Copy',
      text: `Every chunk is stored on ${replicas} different nodes. ${quorum} confirmed copies are enough to save the file.`,
    },
    {
      icon: IconShield,
      title: 'Repair',
      text: 'When a node goes silent, the Master notices within about 15 seconds and makes new copies elsewhere.',
    },
  ];

  return (
    <section id="how-it-works" className="scroll-mt-24 pt-10 sm:pt-14">
      <div className="max-w-3xl">
        <h1 className="text-3xl font-semibold tracking-tight text-slate-900 sm:text-4xl">
          See your files survive a crash.
        </h1>
        <p className="mt-3 text-base leading-relaxed text-slate-600 sm:text-lg">
          Upload a file and watch it spread across five storage nodes. Then switch a node off in the middle of
          the upload, and see the system notice and repair itself.
        </p>
      </div>

      <ol className="mt-8 grid gap-4 sm:grid-cols-3">
        {steps.map(({ icon: Icon, title, text }, i) => (
          <li key={title} className="rounded-2xl border border-slate-100 bg-white p-5 shadow-sm">
            <div className="flex items-center gap-3">
              <span className="flex size-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
                <Icon />
              </span>
              <h2 className="text-base font-semibold text-slate-900">
                <span className="mr-1.5 text-slate-400">{i + 1}.</span>
                {title}
              </h2>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-slate-600">{text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
