# Web UI

```bash
npm run web        # from the project root; opens http://127.0.0.1:5173
```

The Master, the cluster controller and the nodes must be running (`npm run master`, `npm run nodes`).
The page calls them directly from the browser; each server allows this through CORS.

Built with React, Vite and Tailwind CSS v4. Colours: `slate-50` page, white cards, `slate-100` borders,
`slate-900` text, `blue-600` for actions and stored copies, rose for failures, amber for repairs.

## How the page is laid out

| Part | File | What it shows |
|---|---|---|
| How it works | `components/Intro.jsx` | Split, Copy, Repair: the idea before you touch anything |
| Happening now | `components/LiveStatus.jsx` | One plain sentence about the current moment, the file's progress (Split, Send copies, Save, Repair, All safe) and an alert for every crashed node |
| Your cluster | `components/Cluster.jsx` | Node cards with Stop / Start, and under each node the copies it holds, one row per chunk |
| Your files | `components/FilesCard.jsx` | Every file with its health; choose one to see its copies, or download it |
| 1 Upload a file | `components/UploadStep.jsx` | File picker and speed (Slow gives time to stop a node mid-upload) |
| 2 Break a node | `components/BreakStep.jsx` | How to crash a node by hand, or the automatic crash test with its 7 checks |
| 3 Watch it heal | `components/HealStep.jsx` | Crashes, detection and repairs, newest first |

## Where the logic lives

| File | Job | Tests |
|---|---|---|
| `src/lib/story.js` | Decides the "Happening now" sentence and progress step | `test/story.test.js` |
| `src/lib/replicaGrid.js` | Turns upload events and the Master's view into grid cells | `test/replicaGrid.test.js` |
| `src/lib/hooks.js` | Polling the Master, the controller and the event log | |
| `src/components/icons.jsx`, `ui.jsx` | Icons drawn for this project; buttons, cards, badges | |

Both test files run with `npm test` from the project root.
