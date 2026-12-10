import { useState } from 'react';
import { downloadFile } from '@dfs/client-core';
import { blobSink } from '@dfs/client-core/browser';
import { MASTER_URL } from '../lib/api.js';
import { bytes, clock, plural } from '../lib/format.js';
import { Card, Badge, Button } from './ui.jsx';
import { IconFile, IconDownload, IconSpinner } from './icons.jsx';

function health(f, uploadingNow) {
  if (f.status === 'uploading' && f.id === uploadingNow) return { tone: 'busy', text: 'Uploading' };
  if (f.status !== 'complete') return { tone: 'neutral', text: 'Not saved' };
  const { underReplicated, unavailable } = f.chunkHealth;
  if (unavailable > 0) return { tone: 'down', text: `${plural(unavailable, 'chunk')} unreadable` };
  if (underReplicated > 0)
    return { tone: 'warn', text: `${plural(underReplicated, 'chunk')} missing a copy` };
  return { tone: 'good', text: 'All copies safe' };
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export default function FilesCard({ files, selected, uploadingNow, onSelect, disabled, note }) {
  const [downloading, setDownloading] = useState(null);

  async function download(f) {
    setDownloading(f.id);
    try {
      const r = await downloadFile({ masterUrl: MASTER_URL, fileId: f.id, sink: blobSink(f.totalSize) });
      saveBlob(r.output, f.filename);
      note(
        `Downloaded ${f.filename}${r.failovers ? `, skipping ${plural(r.failovers, 'unreachable copy', 'unreachable copies')}` : ''}`,
        'good'
      );
    } catch (err) {
      note(`Download of ${f.filename} failed: ${err.message}`, 'down');
    } finally {
      setDownloading(null);
    }
  }

  return (
    <Card id="files" className="scroll-mt-24 p-4 sm:p-6" aria-labelledby="files-title">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="files-title" className="text-lg font-semibold text-slate-900">
          Your files
        </h2>
        {files?.length > 0 && (
          <p className="text-sm text-slate-500">Choose a file to see where its copies are.</p>
        )}
      </div>

      {!files ? (
        <p className="mt-4 text-sm text-slate-500">Loading files.</p>
      ) : files.length === 0 ? (
        <p className="mt-4 rounded-xl bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">
          No files yet. Upload one in step 1 and it appears here.
        </p>
      ) : (
        <div className="relative -mx-4 mt-4 overflow-x-auto sm:-mx-6">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-left text-xs font-medium text-slate-500">
                <th scope="col" className="py-2 pr-3 pl-4 font-medium sm:pl-6">
                  Name
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Size
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Chunks
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Copies
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Added
                </th>
                <th scope="col" className="py-2 pr-4 pl-3 sm:pr-6">
                  <span className="sr-only">Download</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {files.map((f) => {
                const h = health(f, uploadingNow);
                const isSelected = f.id === selected;
                return (
                  <tr key={f.id} className={isSelected ? 'bg-blue-50/60' : 'hover:bg-slate-50'}>
                    <td className="py-2.5 pr-3 pl-4 sm:pl-6">
                      <button
                        type="button"
                        onClick={() => onSelect(f.id)}
                        disabled={disabled}
                        aria-pressed={isSelected}
                        className="flex max-w-[16rem] cursor-pointer items-center gap-2.5 rounded-md text-left font-medium text-slate-900 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:cursor-default"
                      >
                        <IconFile
                          className={`size-4 shrink-0 ${isSelected ? 'text-blue-600' : 'text-slate-400'}`}
                        />
                        <span className="truncate">{f.filename}</span>
                      </button>
                    </td>
                    <td className="px-3 py-2.5 text-right text-slate-600 tabular-nums">
                      {bytes(f.totalSize)}
                    </td>
                    <td className="px-3 py-2.5 text-right text-slate-600 tabular-nums">{f.totalChunks}</td>
                    <td className="px-3 py-2.5">
                      <Badge tone={h.tone} dot>
                        {h.text}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5 text-slate-500 tabular-nums">{clock(f.createdAt)}</td>
                    <td className="py-2.5 pr-4 pl-3 text-right sm:pr-6">
                      {f.status === 'complete' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => download(f)}
                          disabled={downloading !== null}
                          aria-label={`Download ${f.filename}`}
                        >
                          {downloading === f.id ? (
                            <IconSpinner className="size-3.5" />
                          ) : (
                            <IconDownload className="size-3.5" />
                          )}
                          Download
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
