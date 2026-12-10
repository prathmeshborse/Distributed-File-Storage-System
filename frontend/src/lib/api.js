import { masterApi, controllerApi } from '@dfs/client-core';
import { MASTER_URL, CONTROLLER_URL, NODES } from '@dfs/common/cluster';

// One client for each server, shared by the whole UI.
export const master = masterApi(MASTER_URL);
export const controller = controllerApi(CONTROLLER_URL);
export { MASTER_URL, CONTROLLER_URL, NODES };

// { ok, status, body } -> body, or throw with the server's error message.
export async function unwrap(promise) {
  const r = await promise;
  if (!r.ok) throw new Error(r.body?.error || `HTTP ${r.status}`);
  return r.body;
}
