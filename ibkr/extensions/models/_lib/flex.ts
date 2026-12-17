import { z } from "npm:zod@4.6.7";
import { inspectXml } from "./xml.ts";

const positiveInteger = z.number().int().positive();
export const globalArguments = z.object({
  token: z.string().refine(
    (value) => value.trim().length > 0,
    "Expected a nonblank token",
  )
    .meta({ sensitive: true }),
  queryId: z.string().refine(
    (value) => value.length > 0 && !/[^0-9]/.test(value),
    "Expected an ASCII digit string",
  ).meta({ sensitive: true }),
  maxResponseBytes: positiveInteger.default(10_000_000),
  fetchTimeoutSeconds: positiveInteger.default(120),
  requestTimeoutSeconds: positiveInteger.default(30),
  maxRetries: z.number().int().nonnegative().default(1),
  maxPolls: z.union([z.literal(-1), positiveInteger]).default(-1),
  pollIntervalSeconds: positiveInteger.default(7),
});

const date = z.string().length(10).regex(/^\d{4}-\d{2}-\d{2}$/);
const artifactName = z.string().min(1).max(255).refine(
  (name) =>
    /^[a-z0-9]/i.test(name) && !/[^a-z0-9._-]/i.test(name) &&
    !name.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name),
  "Expected a portable Swamp data name",
);
export const methodArguments = z.object({
  artifactName: artifactName.optional(),
  from: date.optional(),
  to: date.optional(),
});

const BASE =
  "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/";
const THROTTLE_DELAY = 61_000;
const DAY = 86_400_000;
const MAX_TIMER = 2_147_483_647;

const TEMPORARY = new Set([
  "1001",
  "1004",
  "1005",
  "1006",
  "1007",
  "1008",
  "1009",
  "1021",
]);
const TERMINAL = new Map([
  ["1003", "statement unavailable"],
  ["1010", "unsupported template"],
  ["1011", "account inactive"],
  ["1012", "token expired"],
  ["1013", "request not authorized from this IP"],
  ["1014", "invalid query"],
  ["1015", "invalid token"],
  ["1016", "invalid account"],
  ["1017", "invalid reference"],
  ["1020", "invalid request"],
  ["1025", "excessive failed attempts"],
]);

type Operation = "SendRequest" | "GetStatement";
type AttemptResult = { kind: "throttled"; retryAfterMs: number } | {
  kind: "pending";
} | {
  kind: "reference";
  value: string;
} | { kind: "report"; bytes: Uint8Array };

function dateParameters(
  { from, to }: z.infer<typeof methodArguments>,
): Record<string, string> {
  if (from === undefined && to === undefined) return {};
  if (from === undefined || to === undefined) {
    throw new Error("Arguments: from and to must be supplied together");
  }
  const parse = (value: string) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    if (
      !Number.isFinite(time) || timeToDate(time) !== value ||
      value.startsWith("0000")
    ) {
      throw new Error("Arguments: from and to must be valid calendar dates");
    }
    return time;
  };
  const start = parse(from);
  const end = parse(to);
  if (end - start < DAY || end - start > 365 * DAY) {
    throw new Error("Arguments: the date range must span 1–365 calendar days");
  }
  return {
    fd: from.replaceAll("-", ""),
    td: timeToDate(end - DAY).replaceAll("-", ""),
  };
}

function timeToDate(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/** A disposable deadline, with timer slices for durations above the platform limit. */
function deadline(at: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const remaining = at - performance.now();
    if (remaining <= 0) {
      controller.abort();
      return;
    }
    timer = setTimeout(schedule, Math.min(MAX_TIMER, Math.ceil(remaining)));
  };
  schedule();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}

function waitUntil(at: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(new Error("IBKR fetch interrupted"));
    };
    const schedule = () => {
      const remaining = at - performance.now();
      if (remaining <= 0) {
        cleanup();
        resolve();
      } else {
        timer = setTimeout(schedule, Math.min(MAX_TIMER, Math.ceil(remaining)));
      }
    };
    if (signal.aborted) abort();
    else {
      signal.addEventListener("abort", abort, { once: true });
      schedule();
    }
  });
}

class FlexError extends Error {}

function retryAfterMilliseconds(header: string | null): number {
  const value = header?.trim() ?? "";
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // HTTP-date begins with a weekday. Avoid Date.parse's numeric date formats.
  if (!/^[a-z]{3}/i.test(value)) return 0;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  operation: Operation,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > limit - size) {
        void reader.cancel().catch(() => {});
        throw new FlexError(`${operation}: response exceeds maxResponseBytes`);
      }
      size += value.byteLength;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function fetchReport(
  rawGlobalArgs: unknown,
  rawMethodArgs: unknown,
  caller: AbortSignal,
  started: number,
  onPolling: () => void,
): Promise<{ bytes: Uint8Array; checkActive: () => void }> {
  const settings = globalArguments.safeParse(rawGlobalArgs);
  const inputs = methodArguments.safeParse(rawMethodArgs);
  if (!settings.success) {
    throw new Error(
      `Arguments: invalid global argument ${
        String(settings.error.issues[0].path[0] ?? "object")
      }`,
    );
  }
  if (!inputs.success) {
    throw new Error(
      `Arguments: invalid method argument ${
        String(inputs.error.issues[0].path[0] ?? "object")
      }`,
    );
  }
  const dates = dateParameters(inputs.data);
  const config = settings.data;
  const end = started + config.fetchTimeoutSeconds * 1000;
  const total = deadline(end);
  const signal = AbortSignal.any([caller, total.signal]);
  const checkActive = () => {
    if (caller.aborted) throw new Error("IBKR fetch cancelled");
    if (total.signal.aborted || performance.now() >= end) {
      throw new Error("IBKR fetch timeout");
    }
  };

  const pause = async (milliseconds: number) => {
    checkActive();
    try {
      await waitUntil(Math.min(end, performance.now() + milliseconds), signal);
    } catch {
      checkActive();
      throw new Error("IBKR fetch interrupted");
    }
    checkActive();
  };

  const attempt = async (
    operation: Operation,
    query: string,
  ): Promise<AttemptResult> => {
    checkActive();
    const url = new URL(operation, BASE);
    url.search = new URLSearchParams({
      t: config.token,
      q: query,
      v: "3",
      ...(operation === "SendRequest" ? dates : {}),
    }).toString();
    const attemptEnd = Math.min(
      end,
      performance.now() + config.requestTimeoutSeconds * 1000,
    );
    const timeout = deadline(attemptEnd);
    const checkAttempt = () => {
      checkActive();
      if (timeout.signal.aborted || performance.now() >= attemptEnd) {
        throw new Error(`${operation}: request timeout`);
      }
    };

    let bytes: Uint8Array;
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        checkAttempt();
        if (response.status === 429) {
          return {
            kind: "throttled",
            retryAfterMs: retryAfterMilliseconds(
              response.headers.get("Retry-After"),
            ),
          };
        }
        throw new FlexError(`${operation}: HTTP ${response.status}`);
      }
      bytes = await readBounded(
        response.body,
        config.maxResponseBytes,
        operation,
      );
    } catch (error) {
      checkAttempt();
      if (error instanceof FlexError) throw error;
      throw new Error(`${operation}: HTTP request or response interrupted`);
    } finally {
      timeout.dispose();
    }
    checkAttempt();
    let result: ReturnType<typeof inspectXml>;
    try {
      result = inspectXml(bytes, operation);
    } finally {
      checkActive();
    }
    if (result.kind === "report") return { kind: "report", bytes };
    if (result.kind === "success") {
      return { kind: "reference", value: result.reference };
    }
    const { code } = result;
    if (code === "1018") return { kind: "throttled", retryAfterMs: 0 };
    if (code === "1019" && operation === "GetStatement") {
      return { kind: "pending" };
    }
    if (code === "1019") {
      throw new Error(
        "SendRequest: IBKR 1019, generation in progress without a reference",
      );
    }
    if (TEMPORARY.has(code)) {
      throw new Error(`${operation}: temporary IBKR failure ${code}`);
    }
    const description = TERMINAL.get(code);
    throw new Error(
      description
        ? `${operation}: IBKR ${code}, ${description}`
        : `${operation}: unrecognized IBKR failure`,
    );
  };

  const request = async (operation: Operation, query: string) => {
    for (let retries = 0;; retries++) {
      const result = await attempt(operation, query);
      if (result.kind !== "throttled") return result;
      if (retries >= config.maxRetries) {
        throw new Error(`${operation}: IBKR throttled, retry limit reached`);
      }
      checkActive();
      const delay = Math.max(THROTTLE_DELAY, result.retryAfterMs);
      if (end - performance.now() <= delay) {
        throw new Error(
          `${operation}: IBKR throttled, insufficient fetch time to retry`,
        );
      }
      await pause(delay);
    }
  };

  try {
    const submission = await request("SendRequest", config.queryId);
    if (submission.kind !== "reference") {
      throw new Error("SendRequest: invalid Flex XML response");
    }
    onPolling();
    for (let poll = 1;; poll++) {
      await pause(config.pollIntervalSeconds * 1000);
      const result = await request("GetStatement", submission.value);
      if (result.kind === "report") return { bytes: result.bytes, checkActive };
      if (config.maxPolls !== -1 && poll >= config.maxPolls) {
        throw new Error("GetStatement: poll limit reached");
      }
    }
  } finally {
    total.dispose();
  }
}
