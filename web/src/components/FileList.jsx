import { useState } from 'react';
import { downloadFile } from '@dfs/client-core';
import { blobSink } from '@dfs/client-core/browser';
import { MASTER_URL } from '../lib/api.js';
import { bytes, clock, plural } from '../lib/format.js';

function health(f, uploadingNow) {
  if (f.status === 'uploading' && f.id === uploadingNow) return { tone: 'neutral', text: 'Uploading' };
  if (f.status !== 'complete')
    return { tone: 'neutral', text: f.status === 'uploading' ? 'Not saved' : f.status };
  const { underReplicated, unavailable } = f.chunkHealth;
  if (unavailable > 0) return { tone: 'down', text: `${plural(unavailable, 'chunk')} unreadable` };
  if (underReplicated > 0) return { tone: 'warn', text: `${plural(underReplicated, 'chunk')} short a copy` };
  return { tone: 'up', text: 'All copies' };
}

// Save a Blob in the browser's downloads.
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export default function FileList({ files, selected, uploadingNow, onSelect, disabled, note }) {
  const [downloading, setDownloading] = useState(null);

  async function download(f) {
    setDownloading(f.id);
    try {
      const r = await downloadFile({ masterUrl: MASTER_URL, fileId: f.id, sink: blobSink(f.totalSize) });
      saveBlob(r.output, f.filename);
      note(
        `Downloaded ${f.filename}${r.failovers ? `, skipping ${plural(r.failovers, 'unreachable copy', 'unreachable copies')}` : ''}`,
        'up'
      );
    } catch (err) {
      note(`Download of ${f.filename} failed: ${err.message}`, 'down');
    } finally {
      setDownloading(null);
    }
  }

  return (
    <section className="files" aria-labelledby="files-title">
      <h2 id="files-title">Files</h2>
      {!files ? (
        <p className="help">Loading files.</p>
      ) : files.length === 0 ? (
        <p className="help">No files yet. Upload one to see its chunks spread across the nodes.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col" className="num">
                  Size
                </th>
                <th scope="col" className="num">
                  Chunks
                </th>
                <th scope="col">Copies</th>
                <th scope="col">Added</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {files.map((f) => {
                const h = health(f, uploadingNow);
                return (
                  <tr key={f.id} className={f.id === selected ? 'is-selected' : undefined}>
                    <td>
                      <button
                        type="button"
                        className="link"
                        onClick={() => onSelect(f.id)}
                        disabled={disabled}
                        aria-pressed={f.id === selected}
                      >
                        {f.filename}
                      </button>
                    </td>
                    <td className="num">{bytes(f.totalSize)}</td>
                    <td className="num">{f.totalChunks}</td>
                    <td>
                      <span className={`badge badge-${h.tone}`}>{h.text}</span>
                    </td>
                    <td className="muted">{clock(f.createdAt)}</td>
                    <td className="actions">
                      {f.status === 'complete' && (
                        <button
                          type="button"
                          className="btn btn-quiet btn-small"
                          onClick={() => download(f)}
                          disabled={downloading !== null}
                        >
                          {downloading === f.id ? 'Downloading' : 'Download'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
