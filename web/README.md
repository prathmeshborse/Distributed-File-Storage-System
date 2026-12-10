# Web UI

```bash
npm run web        # from the project root; opens http://127.0.0.1:5173
```

The Master, the cluster controller and the nodes must be running (`npm run master`, `npm run nodes`).
The page calls them directly from the browser; each server allows this through CORS.

| Part | File | Data |
|---|---|---|
| Header | `components/Header.jsx` | `GET /api/admin/nodes`, `GET /api/admin/config` |
| Node cards with Stop / Start | `components/NodeTile.jsx` | Master's `/api/admin/nodes` (its view) and the controller's `/nodes` (the real process) |
| Replica grid | `components/Rack.jsx` | Live upload events from `@dfs/client-core`, then `GET /api/files/:id` every second |
| Upload | `components/UploadPanel.jsx` | `uploadFile()` from `@dfs/client-core`, running in the browser |
| Crash test | `components/CrashTest.jsx` | `runStopStartScenario()`, the same code as `npm run e2e:stop-start` |
| Activity | `components/Activity.jsx` | `GET /api/admin/events?after=<id>` every second, plus actions taken on this page |
| Files | `components/FileList.jsx` | `GET /api/files`; Download runs `downloadFile()` in the browser |

`src/lib/replicaGrid.js` holds the logic that decides each cell's colour; it is plain JavaScript with
tests in `test/replicaGrid.test.js` (run by `npm test`).

Cell colours: cyan stored, outlined sending, rose failed, gold repaired (after kintsugi, mending with
gold), striped on a node the Master considers dead.
