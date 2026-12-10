import { useEffect, useRef, useState } from 'react';

// Call `load` now and then every `ms` milliseconds; keep the latest result.
// `load` returns the data or throws. A failed poll keeps the last good data and sets `error`.
export function usePoll(load, ms, deps = []) {
  const [state, setState] = useState({ data: null, error: null });
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let alive = true;
    let timer;
    const tick = async () => {
      try {
        const data = await loadRef.current();
        if (alive) setState({ data, error: null });
      } catch (error) {
        if (alive) setState((s) => ({ data: s.data, error }));
      }
      if (alive) timer = setTimeout(tick, ms);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, ...deps]);

  return state;
}

// The Master's event log, polled once a second with ?after=<last id>.
// Starts from the events the Master already has; forgets them when the Master restarts (bootId).
export function useMasterEvents(master, { keep = 300, ms = 1000 } = {}) {
  const [events, setEvents] = useState([]);
  const cursor = useRef({ bootId: null, after: 0 });

  useEffect(() => {
    let alive = true;
    let timer;
    const tick = async () => {
      try {
        const r = await master.events(cursor.current.after);
        if (r.ok && alive) {
          const { bootId, latestId, events: fresh } = r.body;
          if (bootId !== cursor.current.bootId) {
            cursor.current = { bootId, after: 0 };
            setEvents([]);
            timer = setTimeout(tick, 0); // fetch again from the start of the new log
            return;
          }
          if (fresh.length > 0) {
            cursor.current.after = fresh[fresh.length - 1].id;
            setEvents((prev) => [...prev, ...fresh].slice(-keep));
          } else {
            cursor.current.after = latestId;
          }
        }
      } catch {
        // the Master is down; the header already says so
      }
      if (alive) timer = setTimeout(tick, ms);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [master, keep, ms]);

  return events;
}

// Re-render every `ms` so "3 s ago" style labels stay current.
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
