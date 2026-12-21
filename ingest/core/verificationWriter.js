import { mergePostingObservation } from './jobSignalsWriter.js';

export const VERIFICATION_WRITE_BATCH_SIZE = 50;
const RPC_NAME = 'persist_job_verifications';

const chunks = (items, size) => {
  const output = [];
  for (let offset = 0; offset < items.length; offset += size) output.push(items.slice(offset, offset + size));
  return output;
};

function makeUpdate(item, baseVerification, expectedEtag, now) {
  if (typeof item.row.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.row.id)
    || typeof expectedEtag !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedEtag)) return null;
  const verification = mergePostingObservation(baseVerification, item.observation);
  if (!verification || !['ok', 'dead', 'unknown'].includes(verification.status)) return null;
  const checkedAt = verification.checked_at || item.row.link_checked_at || now();
  return {
    job_id: item.row.id,
    expected_etag: expectedEtag,
    verification,
    link_status: verification.status || item.row.status,
    link_checked_at: checkedAt,
  };
}

/**
 * Persist verifier results in CAS-guarded Postgres RPC batches.
 * Successful normal batches require one API request per 50 jobs. The RPC
 * returns the latest etag + observation for conflicts, so only conflicted
 * rows are re-merged with the existing JS merge semantics and retried.
 */
export async function persistVerifications(db, rows, {
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  attempts = 4,
  batchSize = VERIFICATION_WRITE_BATCH_SIZE,
  now = () => new Date().toISOString(),
} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > VERIFICATION_WRITE_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between 1 and ${VERIFICATION_WRITE_BATCH_SIZE}`);
  }
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error('attempts must be a positive integer');

  const savedIds = new Set();
  const failedIds = new Set();
  let rpcCalls = 0, conflictRetries = 0, failedBatches = 0;

  for (const rowsInBatch of chunks(rows, batchSize)) {
    const items = rowsInBatch.map(row => ({
      row,
      observation: row.verification,
      currentVerification: row.elig_signals?.verification,
      expectedEtag: row.elig_signals_etag,
    }));
    let pending = items;

    for (let attempt = 0; pending.length && attempt < attempts; attempt++) {
      const prepared = new Map();
      const valid = [];
      for (const item of pending) {
        const update = makeUpdate(item, item.currentVerification, item.expectedEtag, now);
        if (update) { prepared.set(item, update); valid.push(item); }
        else failedIds.add(item.row.id);
      }
      pending = valid;
      if (!pending.length) break;
      const currentPayload = pending.map(item => prepared.get(item));

      rpcCalls++;
      let response;
      try {
        response = await db.rpc(RPC_NAME, { p_updates: currentPayload });
      } catch (error) {
        response = { error };
      }
      if (response?.error) {
        if (attempt + 1 < attempts) {
          await sleep(Math.min(1500, 200 * (attempt + 1)));
          continue; // uncertain outcomes are safe to replay because of CAS
        }
        failedBatches++;
        for (const item of pending) failedIds.add(item.row.id);
        pending = [];
        break;
      }

      if (!Array.isArray(response?.data)) {
        failedBatches++;
        for (const item of pending) failedIds.add(item.row.id);
        pending = [];
        break;
      }

      const returned = new Map(response.data.map(result => [String(result.job_id), result]));
      const retry = [];
      for (const item of pending) {
        const result = returned.get(String(item.row.id));
        if (result?.outcome === 'saved') {
          savedIds.add(item.row.id);
          failedIds.delete(item.row.id);
        } else if (result?.outcome === 'conflict' && result.current_etag && attempt + 1 < attempts) {
          // The RPC's conflict result is a fresh database snapshot. Merge the
          // original observation against it, then retry with its etag. If a
          // newer update races this retry, the next RPC returns another conflict.
          item.currentVerification = result.current_verification ?? null;
          item.expectedEtag = result.current_etag;
          conflictRetries++;
          retry.push(item);
        } else {
          failedIds.add(item.row.id);
        }
      }
      pending = retry;
      if (pending.length && attempt + 1 < attempts) await sleep(Math.min(1500, 200 * (attempt + 1)));
    }

    for (const item of pending) failedIds.add(item.row.id);
  }

  return {
    saved: savedIds.size,
    failedIds: [...failedIds],
    rpcCalls,
    conflictRetries,
    failedBatches,
  };
}
