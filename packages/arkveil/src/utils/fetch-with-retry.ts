type FetchWithRetryOptions = {
  timeout?: number;
  retryAttempts?: number;
};

/**
 * The status of an answer with its body, or with `bodyError`, why its body
 * could not be read.
 */
export type Answer = {
  status: number;
  statusText: string;
} & ({ body: string } | { bodyError: unknown });

/**
 * Status codes worth retrying: rate limiting and transient server errors.
 * Client errors (4xx, except 429) are not retried since they won't change.
 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Exponential backoff with jitter to avoid synchronized retry storms. */
function getBackoffDelay(attempt: number): number {
  return Math.pow(2, attempt) * 100 + Math.random() * 100;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * While attempts remain, a network failure, a timeout before a status, a
 * retried status and a 200 whose body cannot be read are tried again. Any
 * other status is final: its body is read once, and a body that cannot be
 * read is reported, never retried. Throws the last network failure or
 * timeout.
 */
export async function fetchWithRetry(
  url: string,
  options: RequestInit,
  { timeout = 5000, retryAttempts = 3 }: FetchWithRetryOptions = {},
): Promise<Answer> {
  for (let attempt = 1; ; attempt++) {
    const answer = await attemptOnce(
      url,
      options,
      timeout,
      !(attempt < retryAttempts),
    );
    if (answer !== undefined) return answer;
    await delay(getBackoffDelay(attempt));
  }
}

/**
 * One attempt: its answer, or `undefined` to try again. Its timer stays armed
 * until the body is read or cancelled, and a response given up is cancelled.
 */
async function attemptOnce(
  url: string,
  options: RequestInit,
  timeout: number,
  last: boolean,
): Promise<Answer | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
      if (last) throw error;
      return undefined;
    }
    const { status, statusText } = response;
    if (isRetryableStatus(status) && !last) {
      response.body?.cancel().catch(() => {});
      controller.abort();
      return undefined;
    }
    try {
      return {
        status,
        statusText,
        body: await readBody(response, controller.signal),
      };
    } catch (bodyError) {
      controller.abort();
      if (status === 200 && !last) return undefined;
      return { status, statusText, bodyError };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The text of the body, read until the attempt is aborted: a body that
 * stalls ends as a timeout does, whether or not `fetch` ends the body on the
 * abort. A body that cannot be read is cancelled.
 */
async function readBody(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  aborted.catch(() => {});
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      if (chunk.done) return text + decoder.decode();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
}
