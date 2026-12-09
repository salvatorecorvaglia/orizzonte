/**
 * The one place Orizzonte talks to the network.
 *
 * Every registry has its own etiquette and we honour all of it here rather than
 * scattering headers and sleeps across seven providers:
 *   - crates.io requires a descriptive User-Agent and caps clients at 1 req/sec.
 *   - Packagist asks that the User-Agent carry a contact address.
 *   - Everyone benefits from ETag revalidation and backoff on 429/5xx.
 */

import { createHash } from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Ceiling on how long a `Retry-After` may put a request to sleep.
 *
 * Registries under load reply with values in the hundreds or thousands of
 * seconds. Honouring those literally means a scan that appears to hang with no
 * way to tell it apart from a bug, so past this point we give up and let the
 * caller fall back to cached data — which is the same outcome, arrived at
 * immediately and visibly.
 */
const MAX_RETRY_AFTER_MS = 60_000;

/** The first try plus its retries. Also scales the whole-request deadline. */
const MAX_ATTEMPTS = 4;

/**
 * How many responses the ETag cache retains.
 *
 * Entries hold full response bodies, so this is the difference between a
 * revalidation cache and a memory leak: one scan of a large monorepo would
 * otherwise pin every packument it fetched for the life of the window.
 */
const MAX_CACHED_RESPONSES = 500;

/**
 * And how much they may weigh in total.
 *
 * A count alone is the wrong unit for a cache of response *bodies*: npm
 * packuments for popular packages run to several megabytes each, so 500 of
 * them is a budget of "somewhere between 5 MB and 2 GB" depending entirely on
 * which packages the workspace happens to use. Bytes bound the thing that
 * actually costs something.
 */
const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** Requests per second, per host. Absent means "no explicit limit". */
const RATE_LIMITS: Record<string, number> = {
  'crates.io': 1,
  'api.osv.dev': 10,
  'api.deps.dev': 10,
  'search.maven.org': 5,
  'packagist.org': 5,
  'repo.packagist.org': 5,
  // Neither publishes a documented cap, but both are hit hard by a large
  // Python or Go monorepo's scan — the same self-imposed politeness limit
  // already applied to osv.dev and deps.dev, so one busy scan cannot burst
  // past what's reasonable for either registry to field unprompted.
  'pypi.org': 10,
  'proxy.golang.org': 10,
};

/** Hosts whose etiquette asks for a contact address in the User-Agent. */
const CONTACT_HOSTS = ['packagist.org'];

export interface HttpOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  method?: 'GET' | 'POST';
  body?: unknown;
  /** Skip the ETag cache for this request. */
  noCache?: boolean;
  /** Per-attempt limit; the entire request, including queueing and retries, has a 4× limit. */
  timeoutMs?: number;
}

interface CachedEntry {
  etag?: string;
  lastModified?: string;
  body: string;
  bytes: number;
}

/**
 * A token bucket that releases one slot per interval. Requests queue rather
 * than fail, so a 200-crate project degrades to "slow" instead of "rate limited".
 */
class HostLimiter {
  private queue: Array<() => void> = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly intervalMs: number;

  constructor(requestsPerSecond: number) {
    this.intervalMs = Math.ceil(1000 / requestsPerSecond);
  }

  /**
   * Waits for this host's next slot.
   *
   * Cancellation matters more here than anywhere else in the client: crates.io
   * is capped at one request per second, so a cancelled scan of a 200-crate
   * project used to go on draining its queue for another three minutes —
   * holding the spinner up and issuing requests on behalf of a question nobody
   * is still asking. A waiter that aborts leaves the queue instead.
   */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }

    return new Promise((resolve, reject) => {
      const release = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = this.queue.indexOf(release);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal?.reason);
      };

      this.queue.push(release);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pump();
    });
  }

  private pump(): void {
    if (this.timer !== undefined) {
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      return;
    }
    next();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, this.intervalMs);
  }
}

export class HttpClient {
  private readonly limiters = new Map<string, HostLimiter>();
  private readonly etagCache = new Map<string, CachedEntry>();
  /** Running total of `etagCache`'s body sizes, so eviction need not re-add them. */
  private etagBytes = 0;
  private userAgent: string;
  /** The User-Agent with the contact address, for the hosts that ask for one. */
  private contactUserAgent: string;

  /**
   * How many requests this client has issued.
   *
   * Exposed so the integration suite can assert its offline guarantee against
   * something real. It used to time a refresh and infer from the duration that
   * no registry was contacted, which is both flaky on a loaded CI runner and
   * not actually evidence of anything.
   */
  private requests = 0;

  /** Serialized UTF-8 response bytes, not a measurement of V8 heap overhead. */
  cacheStatistics(): { entries: number; serializedBytes: number } {
    return { entries: this.etagCache.size, serializedBytes: this.etagBytes };
  }

  get requestCount(): number {
    return this.requests;
  }

  constructor(extensionVersion: string, contactEmail?: string) {
    this.userAgent = buildUserAgent(extensionVersion);
    this.contactUserAgent = buildUserAgent(extensionVersion, contactEmail);
  }

  /** Rebuilds the User-Agent after the user edits `orizzonte.contactEmail`. */
  setContactEmail(extensionVersion: string, contactEmail?: string): void {
    this.userAgent = buildUserAgent(extensionVersion);
    this.contactUserAgent = buildUserAgent(extensionVersion, contactEmail);
  }

  /**
   * The User-Agent for one request.
   *
   * The contact address goes only to the registries that ask for one —
   * Packagist does, to reach clients about unusual traffic. It used to ride on
   * every request, handing the user's email to GitHub, OSV, deps.dev and every
   * other host a scan touches.
   */
  private userAgentFor(url: string): string {
    const host = new URL(url).hostname;
    return CONTACT_HOSTS.some(
      (contact) => host === contact || host.endsWith(`.${contact}`),
    )
      ? this.contactUserAgent
      : this.userAgent;
  }

  async getJson<T>(url: string, options: HttpOptions = {}): Promise<T> {
    const text = await this.request(url, options);
    return JSON.parse(text) as T;
  }

  async postJson<T>(
    url: string,
    body: unknown,
    options: HttpOptions = {},
  ): Promise<T> {
    const text = await this.request(url, {
      ...options,
      method: 'POST',
      body,
      noCache: true,
    });
    return JSON.parse(text) as T;
  }

  async getText(url: string, options: HttpOptions = {}): Promise<string> {
    return this.request(url, options);
  }

  private async request(url: string, options: HttpOptions): Promise<string> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs * MAX_ATTEMPTS > 2_147_483_647
    )
      throw new RangeError(
        'HTTP timeout must be a positive finite supported duration.',
      );
    const deadline = Date.now() + timeoutMs * MAX_ATTEMPTS;
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(
          new DOMException('HTTP request deadline exceeded', 'TimeoutError'),
        ),
      timeoutMs * MAX_ATTEMPTS,
    );
    const signal = options.signal
      ? anySignal([options.signal, controller.signal])
      : controller.signal;
    try {
      return await this.attempt(url, { ...options, signal }, 0, deadline);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Takes a slot from the host's rate limiter, if it has one.
   *
   * Called before every attempt including retries: a 429 is the server asking
   * for *less* traffic, so replaying the request outside the limiter would be
   * precisely backwards.
   */
  private async waitForSlot(url: string, signal?: AbortSignal): Promise<void> {
    const host = new URL(url).host;
    const limit = RATE_LIMITS[host];
    if (limit === undefined) return;

    let limiter = this.limiters.get(host);
    if (!limiter) {
      limiter = new HostLimiter(limit);
      this.limiters.set(host, limiter);
    }
    await limiter.acquire(signal);
  }

  private async attempt(
    url: string,
    options: HttpOptions,
    retryCount: number,
    deadline: number,
    /**
     * Set on the one retry that follows an unmatchable 304 — see below. It
     * suppresses the conditional headers so the server has to send a body.
     */
    skipConditional = false,
  ): Promise<string> {
    options.signal?.throwIfAborted();
    await this.waitForSlot(url, options.signal);
    options.signal?.throwIfAborted();
    if (Date.now() >= deadline)
      throw new DOMException('HTTP request deadline exceeded', 'TimeoutError');
    const cacheKey = etagCacheKey(url, options.headers);
    const cached =
      options.noCache || skipConditional
        ? undefined
        : this.etagCache.get(cacheKey);

    const headers: Record<string, string> = {
      'User-Agent': this.userAgentFor(url),
      Accept: 'application/json',
      ...options.headers,
    };
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }
    if (cached?.lastModified) {
      headers['If-Modified-Since'] = cached.lastModified;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    // Combine the caller's cancellation with our own timeout so a hung registry
    // can never wedge a scan.
    const timeoutMs = Math.min(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      deadline - Date.now(),
    );
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () =>
        timeoutController.abort(
          new DOMException('HTTP attempt timed out', 'TimeoutError'),
        ),
      timeoutMs,
    );
    const signal = options.signal
      ? anySignal([options.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      this.requests++;
      const response = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        body:
          options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal,
      });

      // 304 means our cached copy is still good.
      if (response.status === 304) {
        await discardBody(response);
        if (cached) return cached.body;
        /*
         * A 304 we cannot honour: the entry we validated against was evicted
         * between sending `If-None-Match` and the answer coming back, which a
         * scan large enough to cycle the cache does routinely. The server is
         * right that nothing changed, but we no longer hold the body it is
         * referring to — so ask again unconditionally rather than falling
         * through to the `!response.ok` branch below and reporting a 304 as a
         * failed request.
         */
        if (!skipConditional) {
          return this.attempt(url, options, retryCount, deadline, true);
        }
      }

      if (response.status === 429 || response.status >= 500) {
        if (retryCount < MAX_ATTEMPTS - 1) {
          // Released before waiting: the retry opens its own connection, and
          // an unread body pins this one until garbage collection gets to it.
          await discardBody(response);
          const retryAfter = Number(response.headers.get('retry-after'));
          const requested =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter * 1000
              : 2 ** retryCount * 500;
          // A registry asking us to wait an hour gets a 404-shaped answer
          // instead; the caller falls back to cache rather than appearing hung.
          if (requested > MAX_RETRY_AFTER_MS) {
            throw new HttpError(
              `${response.status} ${response.statusText} (retry-after ${Math.round(requested / 1000)}s exceeds the cap)`,
              response.status,
              url,
            );
          }
          // Sleeping past the deadline and then retrying spends the wait to
          // learn nothing, so stop here and let the caller fall back.
          if (Date.now() + requested >= deadline) {
            throw new HttpError(
              `${response.status} ${response.statusText} (gave up after ${retryCount + 1} attempts)`,
              response.status,
              url,
            );
          }
          await sleep(requested, options.signal);
          return this.attempt(url, options, retryCount + 1, deadline);
        }
      }

      if (!response.ok) {
        // A 404 is routine here — every private or renamed package produces
        // one — so a scan can leave hundreds of unread error bodies behind.
        await discardBody(response);
        throw new HttpError(
          `${response.status} ${response.statusText}`,
          response.status,
          url,
        );
      }

      const body = await readResponseBody(response);
      signal.throwIfAborted();
      if (Date.now() >= deadline)
        throw new DOMException(
          'HTTP request deadline exceeded',
          'TimeoutError',
        );

      if (!options.noCache) {
        const etag = response.headers.get('etag') ?? undefined;
        const lastModified = response.headers.get('last-modified') ?? undefined;
        if (etag || lastModified) {
          this.rememberResponse(cacheKey, {
            etag,
            lastModified,
            body,
            bytes: Buffer.byteLength(body, 'utf8'),
          });
        }
      }

      return body;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Stores a revalidatable response, evicting the least recently stored until
   * the cache is back within both of its bounds. Insertion order is the
   * eviction order: `Map` preserves it, and a re-store deletes first so the
   * entry moves to the end.
   */
  private rememberResponse(key: string, entry: CachedEntry): void {
    this.forget(key);

    // A single response larger than the whole budget is not worth evicting
    // everything else to hold.
    if (entry.bytes > MAX_CACHED_BYTES) return;

    this.etagCache.set(key, entry);
    this.etagBytes += entry.bytes;

    while (
      this.etagCache.size > MAX_CACHED_RESPONSES ||
      this.etagBytes > MAX_CACHED_BYTES
    ) {
      const oldest = this.etagCache.keys().next();
      if (oldest.done) break;
      this.forget(oldest.value);
    }
  }

  /** Drops one entry, keeping the byte total honest. */
  private forget(key: string): void {
    const existing = this.etagCache.get(key);
    if (!existing) return;
    this.etagBytes -= existing.bytes;
    this.etagCache.delete(key);
  }
}

async function readResponseBody(response: Response): Promise<string> {
  const reader = response.body?.getReader?.();
  if (!reader) return response.text();
  let bytes = 0;
  const decoder = new TextDecoder();
  const parts: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new RangeError('Registry response exceeds the supported size.');
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    reader.releaseLock();
  }
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly url: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }

  /** A missing package is an expected outcome, not a failure worth surfacing. */
  get isNotFound(): boolean {
    return this.status === 404;
  }
}

/**
 * The ETag cache key: the URL, plus which credentials asked for it.
 *
 * Keying on the URL alone let one private registry's authenticated response be
 * revalidated and returned for an unauthenticated request to the same URL, and
 * for a request carrying a *different* user's token. The header is hashed
 * rather than stored so the key never carries the credential itself.
 */
function etagCacheKey(
  url: string,
  headers: Record<string, string> | undefined,
): string {
  const auth = headers?.Authorization ?? headers?.authorization;
  if (!auth) return url;
  const digest = createHash('sha256').update(auth).digest('base64url');
  return `${url}\u0000${digest.slice(0, 16)}`;
}

function buildUserAgent(version: string, contactEmail?: string): string {
  const contact = contactEmail?.trim() ? `; mailto=${contactEmail.trim()}` : '';
  return `Orizzonte-VSCode/${version} (+https://github.com/salvatorecorvaglia/orizzonte${contact})`;
}

/**
 * Releases a response whose body will not be read.
 *
 * Node's `fetch` keeps the underlying connection checked out until the body is
 * consumed or cancelled; leaving it to the garbage collector holds sockets open
 * for as long as that takes. Best-effort — a body that is already closed or
 * errored has nothing left to release.
 */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal?.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Combines the caller's cancellation with this request's own timeout.
 *
 * This used to carry a hand-rolled fallback for hosts without
 * `AbortSignal.any`. It was unreachable — `engines.node` requires 22.13, and
 * the API has existed since Node 20 — and it leaked: it detached its listeners
 * only when something aborted, so a request that simply *succeeded* left one
 * listener behind on the caller's signal. That signal covers a whole scan, so
 * the listeners accumulated one per package, which is precisely the leak the
 * fallback's own comment claimed to prevent. Deleting it is the fix.
 */
function anySignal(signals: AbortSignal[]): AbortSignal {
  return AbortSignal.any(signals);
}
