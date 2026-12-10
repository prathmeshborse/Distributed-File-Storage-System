// Thin wrappers around the Master's and the cluster controller's HTTP APIs.
// Work in Node and in the browser. Every call resolves with { ok, status, body }.

async function request(method, url, payload, signal) {
  const res = await fetch(url, {
    method,
    headers: payload === undefined ? {} : { 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal,
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

export const getJson = (url, signal) => request('GET', url, undefined, signal);
export const postJson = (url, payload, signal) => request('POST', url, payload ?? {}, signal);

// The Master's read-only API (see docs/api.md).
export function masterApi(masterUrl) {
  const get = (path) => getJson(`${masterUrl}${path}`);
  return {
    health: () => getJson(`${masterUrl}/health`),
    config: () => get('/api/admin/config'),
    nodes: () => get('/api/admin/nodes'),
    replication: () => get('/api/admin/replication'),
    events: (after = 0) => get(`/api/admin/events?after=${after}`),
    files: (status) => get(`/api/files${status ? `?status=${status}` : ''}`),
    file: (fileId) => get(`/api/files/${fileId}`),
    manifest: (fileId) => get(`/api/files/${fileId}/manifest`),
  };
}

// The dev-only cluster controller (see backend/cluster-controller/).
export function controllerApi(controllerUrl) {
  return {
    nodes: () => getJson(`${controllerUrl}/nodes`),
    node: (id) => getJson(`${controllerUrl}/nodes/${id}`),
    logs: (id) => getJson(`${controllerUrl}/nodes/${id}/logs`),
    stop: (id, signal = 'SIGKILL') => postJson(`${controllerUrl}/nodes/${id}/stop?signal=${signal}`),
    start: (id) => postJson(`${controllerUrl}/nodes/${id}/start`),
  };
}
