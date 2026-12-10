import { useRef, useState } from 'react';
import { uploadFile, CHUNK_SIZE } from '@dfs/client-core';
import { browserFileSource } from '@dfs/client-core/browser';
import { MASTER_URL } from '../lib/api.js';
import { bytes, plural } from '../lib/format.js';

const SPEEDS = [
  { ms: 0, label: 'Normal' },
  { ms: 500, label: 'Slow' },
  { ms: 1500, label: 'Slower' },
];

// Pick a file, optionally in slow motion so there is time to stop a node mid-upload.
export default function UploadPanel({ busy, setBusy, onUploadEvent, note }) {
  const input = useRef(null);
  const [file, setFile] = useState(null);
  const [delay, setDelay] = useState(500);
  const [progress, setProgress] = useState(null); // { done, total, failed }
  const [result, setResult] = useState(null); // { tone, text }

  const chunks = file ? Math.ceil(file.size / CHUNK_SIZE) : 0;

  async function upload() {
    if (!file) return;
    setBusy('upload');
    setResult(null);
    setProgress({ done: 0, total: chunks, failed: 0 });
    try {
      const r = await uploadFile({
        masterUrl: MASTER_URL,
        source: browserFileSource(file),
        streams: delay > 0 ? 2 : 4,
        chunkDelayMs: delay,
        onEvent: (e) => {
          onUploadEvent(e, file.name);
          if (e.type === 'chunk-done') {
            setProgress((p) => ({ done: e.done, total: e.total, failed: p.failed + e.failed.length }));
          }
        },
      });
      const short = r.underReplicatedChunks;
      setResult({
        tone: 'up',
        text: short
          ? `Saved. ${plural(short, 'chunk is', 'chunks are')} short a copy; repair adds ${short === 1 ? 'it' : 'them'} within a minute.`
          : 'Saved with every copy in place.',
      });
    } catch (err) {
      const failed = err.body?.failedChunks?.map((c) => c.index);
      setResult({
        tone: 'down',
        text: failed?.length
          ? `Not saved: ${plural(failed.length, 'chunk')} (${failed.join(', ')}) reached fewer than 2 copies. Start the stopped nodes and upload again.`
          : `Not saved: ${err.message}`,
      });
      note(`Upload of ${file.name} failed`, 'down');
    } finally {
      setBusy(null);
    }
  }

  const pct = progress ? Math.round((progress.done / Math.max(progress.total, 1)) * 100) : 0;

  return (
    <section className="panel" aria-labelledby="upload-title">
      <h2 id="upload-title">Upload</h2>

      <div className="file-pick">
        <input
          ref={input}
          id="file-input"
          type="file"
          className="visually-hidden"
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setResult(null);
            setProgress(null);
          }}
        />
        <label htmlFor="file-input" className="btn btn-quiet">
          {file ? 'Choose another' : 'Choose a file'}
        </label>
        <p className="file-name">
          {file ? (
            <>
              <strong>{file.name}</strong>
              <span className="muted">
                {' '}
                {bytes(file.size)}, {plural(chunks, 'chunk')}
              </span>
            </>
          ) : (
            <span className="muted">Nothing chosen yet</span>
          )}
        </p>
      </div>

      <fieldset className="segmented">
        <legend>Speed</legend>
        {SPEEDS.map((s) => (
          <label key={s.ms}>
            <input type="radio" name="speed" checked={delay === s.ms} onChange={() => setDelay(s.ms)} />
            <span>{s.label}</span>
          </label>
        ))}
      </fieldset>
      <p className="help">Slow pauses before each chunk, so you have time to stop a node mid-upload.</p>

      <button type="button" className="btn btn-primary" onClick={upload} disabled={!file || busy !== null}>
        {busy === 'upload' ? 'Uploading' : 'Upload'}
      </button>

      {progress && (
        <div className="progress" aria-live="polite">
          <div className="bar">
            <span style={{ width: `${pct}%` }} />
          </div>
          <p>
            {progress.done} of {plural(progress.total, 'chunk')} sent
            {progress.failed > 0 && (
              <span className="text-down">, {plural(progress.failed, 'copy', 'copies')} failed</span>
            )}
          </p>
        </div>
      )}
      {result && <p className={`result text-${result.tone}`}>{result.text}</p>}
    </section>
  );
}
