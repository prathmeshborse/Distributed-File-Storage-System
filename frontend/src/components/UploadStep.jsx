import { useState } from 'react';
import { uploadFile, CHUNK_SIZE } from '@dfs/client-core';
import { browserFileSource } from '@dfs/client-core/browser';
import { MASTER_URL } from '../lib/api.js';
import { bytes, plural } from '../lib/format.js';
import { Card, Button, StepHeader } from './ui.jsx';
import { IconUpload, IconFile, IconSpinner } from './icons.jsx';

const SPEEDS = [
  { ms: 0, label: 'Normal' },
  { ms: 800, label: 'Slow' },
  { ms: 2000, label: 'Slower' },
];

// Step 1: pick a file and upload it, optionally in slow motion.
export default function UploadStep({ busy, setBusy, onUploadEvent, note }) {
  const [file, setFile] = useState(null);
  const [delay, setDelay] = useState(800);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);

  const chunks = file ? Math.ceil(file.size / CHUNK_SIZE) : 0;

  function choose(f) {
    if (!f) return;
    setFile(f);
    setResult(null);
    setProgress(null);
  }

  async function upload() {
    setBusy('upload');
    setResult(null);
    setProgress({ done: 0, total: chunks });
    try {
      const r = await uploadFile({
        masterUrl: MASTER_URL,
        source: browserFileSource(file),
        streams: delay > 0 ? 2 : 4,
        chunkDelayMs: delay,
        onEvent: (e) => {
          onUploadEvent(e, file.name);
          if (e.type === 'chunk-done') setProgress({ done: e.done, total: e.total });
        },
      });
      setResult({
        ok: true,
        text: r.underReplicatedChunks
          ? `Saved. ${plural(r.underReplicatedChunks, 'chunk is', 'chunks are')} missing a copy, and the Master will repair ${r.underReplicatedChunks === 1 ? 'it' : 'them'}.`
          : 'Saved, with every copy in place.',
      });
    } catch (err) {
      const failed = err.body?.failedChunks?.map((c) => c.index);
      setResult({
        ok: false,
        text: failed?.length
          ? `Not saved: ${plural(failed.length, 'chunk')} got fewer than 2 copies. Start the stopped nodes and try again.`
          : `Not saved: ${err.message}`,
      });
      note(`Upload of ${file.name} failed`, 'down');
    } finally {
      setBusy(null);
    }
  }

  const pct = progress ? Math.round((progress.done / Math.max(progress.total, 1)) * 100) : 0;

  return (
    <Card className="space-y-4 p-5" aria-labelledby="step-upload">
      <StepHeader n={1} title={<span id="step-upload">Upload a file</span>}>
        Any file works. Every 5 MB becomes one chunk.
      </StepHeader>

      <label
        htmlFor="file-input"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          choose(e.dataTransfer.files?.[0]);
        }}
        className={`flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed p-4 transition-colors ${
          dragging ? 'border-blue-400 bg-blue-50' : 'border-slate-200 hover:border-blue-300 hover:bg-slate-50'
        }`}
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600">
          {file ? <IconFile /> : <IconUpload />}
        </span>
        <span className="min-w-0 text-sm">
          {file ? (
            <>
              <span className="block truncate font-medium text-slate-900">{file.name}</span>
              <span className="text-slate-500">
                {bytes(file.size)}, {plural(chunks, 'chunk')}. Click to change.
              </span>
            </>
          ) : (
            <>
              <span className="block font-medium text-slate-900">Choose a file</span>
              <span className="text-slate-500">or drop it here</span>
            </>
          )}
        </span>
        <input
          id="file-input"
          type="file"
          className="sr-only"
          onChange={(e) => choose(e.target.files?.[0])}
          disabled={busy !== null}
        />
      </label>

      <div>
        <p className="mb-2 text-sm font-medium text-slate-700" id="speed-label">
          Upload speed
        </p>
        <div
          className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1"
          role="group"
          aria-labelledby="speed-label"
        >
          {SPEEDS.map((s) => (
            <button
              key={s.ms}
              type="button"
              aria-pressed={delay === s.ms}
              onClick={() => setDelay(s.ms)}
              className={`cursor-pointer rounded-lg py-1.5 text-sm font-medium transition-all active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-blue-600 ${
                delay === s.ms ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          Slow pauses before each chunk, which gives you time to stop a node mid-upload.
        </p>
      </div>

      <Button className="w-full" onClick={upload} disabled={!file || busy !== null}>
        {busy === 'upload' ? <IconSpinner className="size-4" /> : <IconUpload className="size-4" />}
        {busy === 'upload' ? 'Uploading' : 'Upload'}
      </Button>

      {progress && (
        <div aria-live="polite">
          <div className="h-1.5 overflow-hidden rounded-full bg-slate-100">
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="mt-1.5 text-xs text-slate-500">
            {progress.done} of {plural(progress.total, 'chunk')} sent
          </p>
        </div>
      )}
      {result && (
        <p className={`text-sm font-medium ${result.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
          {result.text}
        </p>
      )}
    </Card>
  );
}
