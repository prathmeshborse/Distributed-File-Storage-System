# Benchmarks and failure experiments

## Benchmarks

Everything runs on one laptop, so these are relative measurements, not production figures. Each number comes from a script in this repository.

### Consistent hashing (simulation)

Setup: 10 nodes, 100,000 keys (`chunk-0` to `chunk-99999`), SHA-256 truncated to 32 bits, one node removed for the movement test. Reproduce with `npm run ring:experiment`. The result is deterministic.

| Virtual nodes per node | Fewest keys on a node | Most keys on a node | Max/min ratio | Busiest node vs. fair share | Keys moved when 1 node is removed |
|---|---|---|---|---|---|
| 1 | 268 | 30,704 | 114.6 | 207% over | 15.0% |
| 10 | 5,372 | 13,792 | 2.57 | 37.9% over | 11.9% |
| 150 | 8,973 | 10,870 | 1.21 | 8.7% over | 10.4% |

A perfect split is 10,000 keys per node. For comparison, plain `hash % N` going from 10 to 9 nodes moves **89.9%** of keys. This measures placement only and says nothing about disk or network behavior.

### System measurements

| Metric | Result | Setup |
|---|---|---|
| Bytes the client sends for an upload | **3.0x** the file size at 3 replicas, 1.0x at 1 replica | The cost of client fan-out |
| Client peak memory | About 429 MiB uploading a 50 MiB file, about 244 MiB uploading a 500 MiB file | `/usr/bin/time -l` on macOS. It does not grow with file size |
| Failure detection time (kill to marked dead) | **12.0, 13.9, 14.5 s** (median 13.9) | 5 s heartbeat, 16 s key lifetime, 3 s monitor loop. 3 runs |
| Full recovery after killing a node | **85.8 s** after the kill | 1 run. The node held 23 chunks (about 115 MiB). 13.8 s detection, 60 s grace period, about 12 s copying. Chunks were under-replicated for 72 s |
| Repair copy rate | At most 10 chunks per 5 s pass (about 10 MiB/s) | The throttle, not the machine, set the speed. Observed passes: 10, 10, 3 chunks |

### Not measured yet

- Upload throughput for 1 stream against several streams at 3 replicas. Early exploratory runs on a single machine were noisy and showed no consistent gain, so no claim is made.
- Upload speed with `fsync` on against off.
- Read distribution before and after replica rotation on the same file. After rotation, the first-choice replicas of a 10-chunk file were spread over 4 of the 5 nodes.
- Recovery time over more than one run, and with different grace periods.

## Failure Experiments

Each scenario was run on purpose on the live system, and what actually happened is recorded.

| Scenario | Expected | What actually happened | Fix |
|---|---|---|---|
| `upload-init` with an invalid chunk hash | Rejected before any work | 400 with a clear message, nothing written | None needed |
| `upload-init` with 2 alive nodes but 3 replicas required | Refuse rather than write an under-replicated file | Refused with an error naming the shortfall, nothing written | None needed |
| Error injected in `upload-init` after the inserts, before commit | No partial file left behind | Transaction rolled back, 0 rows in `files`, `chunks` and `chunk_locations` | None needed |
| Storage node request with a missing, wrong-chunk, tampered, or wrong-operation ticket | Rejected without reading the body | 401 with the reason (`malformed`, `wrong chunk`, `bad signature`, `wrong operation`) | None needed |
| Re-upload an already stored chunk | Harmless | Nodes replied 200 `alreadyExisted`, no duplicate files | None needed |
| 1 of 3 target nodes down during an upload | Upload still succeeds, chunk recorded as under-replicated | `complete` returned 200 with 2 confirmed copies, the dead node's pending row was deleted | None needed. Repair restores the third copy |
| 2 of 3 target nodes down during an upload | Quorum fails, nothing falsely committed | `complete` returned 409 (`confirmed: 1, needed: 2`), the file stayed `uploading` and all rows stayed `pending` | None needed. The client may retry |
| Download of an unfinished upload | Not served | 409 `file is uploading, not downloadable` | None needed |
| Client killed in the middle of an upload | Nothing committed or served | File stuck in `uploading`, 0 committed copies, leftover pending rows and chunk files | Abandoned-upload cleanup is future work |
| Download after a storage node is killed | Fail over to another replica | Byte-identical (SHA-256 match). 7 failovers, matching the 7 chunks whose first replica was on the dead node | None needed |
| One stored chunk corrupted on disk, then downloaded | Corrupt copy detected and skipped | Hash check caught it (`corrupt replicas 1`), another replica was used, output byte-identical | The corrupt copy stays marked committed. Needs an integrity scrubber |
| Forged heartbeat | Rejected | 401 `bad signature` | None needed |
| Node status forced to `dead` while its heartbeats continue | Master corrects it | All five nodes returned to `alive` within seconds | None needed |
| Redis stopped | Node statuses must not change | All nodes stayed `alive`, the monitor logged once and resumed when Redis returned | None needed |
| Upload after the Master marked a node dead | No writes to the dead node | `failed node writes 0`, the ring was rebuilt from alive nodes and only the dead node's copies moved elsewhere | None needed |
| Upload right after a kill, before detection | Quorum absorbs the failures | 2 to 4 writes failed (`ECONNREFUSED`), uploads still completed, those chunks ended with 2 copies | Repair restores the third copy (verified byte-identical download) |
| Node killed and stays dead | Detected, then healed after the grace period | Detected after 13.8 s, back to 3 copies for every chunk 85.8 s after the kill | None needed |
| Repair target stops answering before being marked dead | Repair should not keep retrying it | Observed 3 passes of wasted attempts. Now one attempt, then the node is avoided for 30 s (integration test) | Fixed |
| Node killed in the middle of an upload, restarted a few seconds later (`npm run e2e:stop-start`) | Upload succeeds; copies to the dead node fail; later chunks land on it again; repair fixes the gap | Upload returned 200 with 3 of 12 chunks under-replicated; those chunks were back to 3 copies 2 to 5 s after `complete`; download byte-identical. 3 runs, Linux test machine | None needed |
| Dead node returns after its chunks were re-replicated | Cluster stays correct | Data intact, but 30 of 60 chunks ended with 4 healthy copies | Not fixed: excess-replica cleanup is future work |

Not yet tried: killing a node during a download, restarting the Master mid-operation, and a network drop partway through a file.
