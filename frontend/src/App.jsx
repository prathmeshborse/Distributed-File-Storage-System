import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { master, controller, unwrap } from './lib/api.js';
import { usePoll, useMasterEvents, useNow } from './lib/hooks.js';
import { applyUploadEvent, applyServerDetail, repairedSet, countCells } from './lib/replicaGrid.js';
import { describeNow } from './lib/story.js';
import Navbar, { clusterStatus } from './components/Navbar.jsx';
import Intro from './components/Intro.jsx';
import LiveStatus from './components/LiveStatus.jsx';
import Cluster from './components/Cluster.jsx';
import UploadStep from './components/UploadStep.jsx';
import BreakStep from './components/BreakStep.jsx';
import HealStep from './components/HealStep.jsx';
import FilesCard from './components/FilesCard.jsx';
import Footer from './components/Footer.jsx';

export default function App() {
  const now = useNow(1000);
  const config = usePoll(() => unwrap(master.config()), 15000);
  const nodes = usePoll(() => unwrap(master.nodes()), 1000);
  const procs = usePoll(() => unwrap(controller.nodes()), 1000);
  const files = usePoll(() => unwrap(master.files()), 2000);
  const events = useMasterEvents(master);
  const repaired = useMemo(() => repairedSet(events), [events]);

  const [grid, setGrid] = useState(null); // what the cluster view shows
  const [selected, setSelected] = useState(null); // file whose Master view is merged into the grid
  const [upload, setUpload] = useState(null); // the upload running from this page (for "Happening now")
  const [busy, setBusy] = useState(null); // 'upload' | 'crash-test' | null
  const [local, setLocal] = useState([]); // actions taken on this page, for the activity list
  const currentUpload = useRef(null);

  const note = useCallback((text, tone = 'neutral') => {
    setLocal((prev) => [...prev.slice(-100), { at: new Date().toISOString(), text, tone }]);
  }, []);

  // After an upload, follow the Master's view of that file every second: repairs show up here.
  const detail = usePoll(() => (selected ? unwrap(master.file(selected)) : null), 1000, [selected]);
  const file = detail.data && detail.data.id === selected ? detail.data : null;
  useEffect(() => {
    if (file) setGrid((g) => applyServerDetail(g, file, repaired));
  }, [file, repaired]);

  // Every event from uploadFile() updates the grid and the "Happening now" sentence.
  const onUploadEvent = useCallback((e, name) => {
    setGrid((g) => applyUploadEvent(g, e, name));
    switch (e.type) {
      case 'hashing':
        setUpload({ name, stage: 'hashing', done: e.done, total: e.total, failed: 0, failedNodes: [] });
        break;
      case 'planned':
        currentUpload.current = e.fileId;
        setSelected(null);
        setUpload((u) => ({ ...u, fileId: e.fileId, stage: 'sending', done: 0, total: e.chunks.length }));
        break;
      case 'chunk-done':
        setUpload((u) => ({
          ...u,
          done: e.done,
          failed: u.failed + e.failed.length,
          failedNodes: [...new Set([...u.failedNodes, ...e.failed])].sort(),
        }));
        break;
      case 'completing':
        setUpload((u) => ({ ...u, stage: 'completing' }));
        break;
      case 'complete':
      case 'complete-rejected':
        setUpload((u) => ({ ...u, stage: e.type === 'complete' ? 'saved' : 'rejected' }));
        setSelected(currentUpload.current);
        break;
      default:
    }
  }, []);

  const showFile = useCallback((fileId) => {
    setUpload(null);
    setGrid(null);
    setSelected(fileId);
    document.getElementById('cluster')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const stopNode = useCallback(
    async (id) => {
      const r = await controller.stop(id);
      note(r.ok ? `You stopped ${id}` : `Could not stop ${id}: ${r.body.error}`, 'down');
    },
    [note]
  );

  const startNode = useCallback(
    async (id) => {
      const r = await controller.start(id);
      note(r.ok ? `You started ${id}` : `Could not start ${id}: ${r.body.error}`, r.ok ? 'good' : 'down');
    },
    [note]
  );

  const controllerOnline = !procs.error && procs.data !== null;
  const status = clusterStatus({
    nodes: nodes.data,
    procs: controllerOnline ? procs.data : null,
    masterError: nodes.error,
  });
  const story = describeNow({
    upload: upload?.stage === 'saved' && file ? null : upload,
    file: upload && upload.stage !== 'saved' ? null : file,
    nodes: nodes.data,
    procs: controllerOnline ? procs.data : null,
    config: config.data,
    repairedCopies: countCells(grid).repaired,
    now,
  });

  return (
    <div id="top" className="min-h-screen bg-slate-50 text-slate-900 antialiased">
      <Navbar status={status} />

      <main className="mx-auto max-w-7xl px-4 pb-16 sm:px-6 lg:px-8">
        <Intro replicas={config.data?.replicas} quorum={config.data?.writeQuorum} />

        <div className="mt-10 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
          <div className="min-w-0 space-y-6">
            <LiveStatus story={story} />
            <Cluster
              nodes={nodes.data}
              procs={controllerOnline ? procs.data : null}
              grid={grid}
              now={now}
              onStop={stopNode}
              onStart={startNode}
              locked={busy === 'crash-test'}
            />
            <FilesCard
              files={files.data?.files}
              selected={grid?.fileId ?? selected}
              uploadingNow={
                upload?.stage === 'sending' || upload?.stage === 'completing' ? upload.fileId : null
              }
              onSelect={showFile}
              disabled={busy !== null}
              note={note}
            />
          </div>

          <aside className="space-y-6" aria-label="Try it">
            <UploadStep busy={busy} setBusy={setBusy} onUploadEvent={onUploadEvent} note={note} />
            <BreakStep
              busy={busy}
              setBusy={setBusy}
              onUploadEvent={onUploadEvent}
              note={note}
              controllerOnline={controllerOnline}
            />
            <HealStep events={events} local={local} />
          </aside>
        </div>
      </main>

      <Footer status={status} controllerOnline={controllerOnline} />
    </div>
  );
}
