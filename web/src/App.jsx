import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { master, controller, unwrap } from './lib/api.js';
import { usePoll, useMasterEvents, useNow } from './lib/hooks.js';
import { applyUploadEvent, applyServerDetail, repairedSet } from './lib/replicaGrid.js';
import Header from './components/Header.jsx';
import Rack from './components/Rack.jsx';
import FileList from './components/FileList.jsx';
import UploadPanel from './components/UploadPanel.jsx';
import CrashTest from './components/CrashTest.jsx';
import Activity from './components/Activity.jsx';

export default function App() {
  const now = useNow(1000);
  const config = usePoll(() => unwrap(master.config()), 15000);
  const nodes = usePoll(() => unwrap(master.nodes()), 1000);
  const procs = usePoll(() => unwrap(controller.nodes()), 1000);
  const files = usePoll(() => unwrap(master.files()), 2000);
  const events = useMasterEvents(master);
  const repaired = useMemo(() => repairedSet(events), [events]);

  // What the grid shows: the upload in progress, or a file picked from the list.
  const [grid, setGrid] = useState(null);
  const [selected, setSelected] = useState(null); // file whose Master view is merged into the grid
  const [busy, setBusy] = useState(null); // 'upload' | 'crash-test' | null
  const [local, setLocal] = useState([]); // things done from this page, for the activity feed
  const currentUpload = useRef(null);
  const [uploadingNow, setUploadingNow] = useState(null); // file id of the upload in progress

  const note = useCallback((text, tone = 'neutral', extra = {}) => {
    setLocal((prev) => [
      ...prev.slice(-100),
      { at: new Date().toISOString(), text, tone, local: true, ...extra },
    ]);
  }, []);

  // Keep the grid in step with the Master once an upload has finished (repairs appear here).
  const detail = usePoll(() => (selected ? unwrap(master.file(selected)) : null), 1000, [selected]);
  useEffect(() => {
    if (detail.data && detail.data.id === selected) {
      setGrid((g) => applyServerDetail(g, detail.data, repaired));
    }
  }, [detail.data, repaired, selected]);

  // Events from uploadFile(): drive the grid live.
  const onUploadEvent = useCallback((e, filename) => {
    if (e.type === 'planned') {
      currentUpload.current = e.fileId;
      setUploadingNow(e.fileId);
      setSelected(null);
    }
    setGrid((g) => applyUploadEvent(g, e, filename));
    if (e.type === 'complete' || e.type === 'complete-rejected') {
      setUploadingNow(null);
      setSelected(currentUpload.current);
    }
  }, []);

  const showFile = useCallback((fileId) => {
    setGrid(null);
    setSelected(fileId);
  }, []);

  const stopNode = useCallback(
    async (id) => {
      const r = await controller.stop(id);
      if (r.ok) note(`You stopped ${id}`, 'down', { kind: 'stop', nodeId: id });
      else note(`Could not stop ${id}: ${r.body.error}`, 'down');
    },
    [note]
  );

  const startNode = useCallback(
    async (id) => {
      const r = await controller.start(id);
      if (r.ok) note(`You started ${id}`, 'up', { kind: 'start', nodeId: id });
      else note(`Could not start ${id}: ${r.body.error}`, 'down');
    },
    [note]
  );

  return (
    <div className="app">
      <Header
        config={config.data}
        nodes={nodes.data}
        masterError={nodes.error}
        controllerError={procs.error}
      />
      <main className="layout">
        <section className="primary" aria-label="Cluster">
          <Rack
            nodes={nodes.data}
            procs={procs.error ? null : procs.data}
            grid={grid}
            now={now}
            onStop={stopNode}
            onStart={startNode}
            locked={busy === 'crash-test'}
          />
          <FileList
            files={files.data?.files}
            selected={grid?.fileId ?? selected}
            uploadingNow={uploadingNow}
            onSelect={showFile}
            disabled={busy !== null}
            note={note}
          />
        </section>
        <aside className="side">
          <UploadPanel busy={busy} setBusy={setBusy} onUploadEvent={onUploadEvent} note={note} />
          <CrashTest busy={busy} setBusy={setBusy} onUploadEvent={onUploadEvent} note={note} />
          <Activity events={events} local={local} />
        </aside>
      </main>
    </div>
  );
}
