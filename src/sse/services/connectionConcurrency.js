// Пустое поле наследует настройку сервера. Явный 0 отключает местный
// лимит даже при положительном значении в окружении.
export function normalizeMaxConcurrentRequests(value) {
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const DEFAULT_MAX_CONCURRENT = normalizeMaxConcurrentRequests(process.env.CONNECTION_DEFAULT_MAX_CONCURRENT) ?? 0;

const inflight = new Map(); // connectionId -> count

/**
 * Read the concurrency cap for an account.
 * @param {object} connection - Connection record (from providerConnections)
 * @returns {number}
 */
export function connectionMaxConcurrent(connection) {
  return normalizeMaxConcurrentRequests(connection?.maxConcurrentRequests) ?? DEFAULT_MAX_CONCURRENT;
}

/**
 * In-memory counter of currently dispatched (or streaming) requests on an
 * account.
 * @param {string} connectionId
 * @returns {number}
 */
export function getInflightCount(connectionId) {
  return inflight.get(connectionId) ?? 0;
}

export function hasConnectionSlot(connectionId, max = DEFAULT_MAX_CONCURRENT) {
  return max === 0 || getInflightCount(connectionId) < max;
}

/**
 * Atomically try to take a slot. Synchronous and race-free on the event loop
 * because selection never awaits between this call and consuming the result.
 * @param {string} connectionId
 * @param {number} max - cap for this account
 * @returns {boolean} true if the slot was acquired
 */
export function tryAcquireConnectionSlot(connectionId, max) {
  if (!hasConnectionSlot(connectionId, max)) return false;
  // При включении лимита уже открытые потоки тоже занимают места.
  inflight.set(connectionId, getInflightCount(connectionId) + 1);
  return true;
}

/**
 * Release a slot that was acquired via tryAcquireConnectionSlot.
 * @param {string|null} connectionId
 */
export function releaseConnectionSlot(connectionId) {
  if (!connectionId) return;
  const current = inflight.get(connectionId) ?? 0;
  if (current <= 1) inflight.delete(connectionId);
  else inflight.set(connectionId, current - 1);
}

/**
 * Wrap a success Response so its account slot frees when the upstream body
 * closes (streams hold their provider slot until the last byte) or the client
 * cancels. Non-stream JSON responses still release at pipe completion.
 * @param {Response|null} response
 * @param {string} connectionId
 * @returns {Response}
 */
export function withSlotRelease(response, connectionId, signal) {
  if (!response || !connectionId || !response.body) {
    releaseConnectionSlot(connectionId);
    return response;
  }
  let done = false;
  const release = () => {
    if (!done) {
      done = true;
      signal?.removeEventListener("abort", release);
      releaseConnectionSlot(connectionId);
    }
  };

  if (signal?.aborted) release();
  else signal?.addEventListener("abort", release, { once: true });
  const { readable, writable } = new TransformStream({ flush: release });
  // pipeTo settles on EOF, upstream error and downstream cancellation.
  response.body.pipeTo(writable).then(release, release);
  return new Response(readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// Test hooks.
export function _resetConcurrency() {
  inflight.clear();
}
