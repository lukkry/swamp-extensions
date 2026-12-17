import assert from "node:assert/strict";
// @deno-types="npm:@types/sinonjs__fake-timers@15.0.1"
import { install } from "npm:@sinonjs/fake-timers@15.0.0";
import { model } from "./ibkr.ts";

const token = "synthetic +&?#/token";
const queryId = "00042";
const reference = "ref +&?#/synthetic";
const encoder = new TextEncoder();
const report =
  "\uFEFF<?xml version='1.0' encoding='UTF-8'?>\r\n<FlexQueryResponse>café</FlexQueryResponse>\r\n";
const success = (extra = "") =>
  `<FlexStatementResponse><Status>Success</Status><ReferenceCode>${
    reference.replaceAll("&", "&amp;")
  }</ReferenceCode>${extra}</FlexStatementResponse>`;
const failure = (code: string) =>
  `<FlexStatementResponse><Status>Fail</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>upstream-private</ErrorMessage></FlexStatementResponse>`;
const reply = (body: string) =>
  new Response(encoder.encode(body), {
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
  });

type Fixture = string | ((signal: AbortSignal) => Response | Promise<Response>);
const TEST_START = Date.UTC(2026, 11, 12, 9, 15, 3, 42);

async function run(
  fixtures: Fixture[],
  globalArgs: Record<string, unknown> = {},
  args: Record<string, unknown> = {},
  cancelAt?: number,
) {
  const clock = install({
    now: TEST_START,
    toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
  });
  const caller = new AbortController();
  if (cancelAt !== undefined) {
    setTimeout(() => caller.abort(new Error(token)), cancelAt);
  }
  const requests: {
    url: URL;
    time: number;
    method?: string;
    redirect?: string;
  }[] = [];
  const writes: { spec: string; name: string; bytes: Uint8Array }[] = [];
  const logs: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    requests.push({
      url: new URL(input.toString()),
      time: performance.now(),
      method: init?.method,
      redirect: init?.redirect,
    });
    const fixture = fixtures[requests.length - 1];
    return Promise.resolve(
      typeof fixture === "function"
        ? fixture(init!.signal!)
        : reply(fixture ?? failure("1025")),
    );
  };
  let error: string | undefined;
  let result: unknown;
  let settledAt = 0;
  try {
    const invocation = model.methods.fetch_report.execute(args, {
      globalArgs: { token, queryId, ...globalArgs },
      signal: caller.signal,
      logger: { info: (message) => logs.push(message) },
      createFileWriter: (spec, name) => ({
        writeAll: (bytes) => {
          writes.push({ spec, name, bytes });
          return Promise.resolve({ name, version: 1 });
        },
      }),
    }).then(
      (value) => result = value,
      (reason: Error) => error = reason.message,
    ).finally(() => settledAt = performance.now());
    await clock.runAllAsync();
    await invocation;
    if (error) {
      for (
        const value of [
          token,
          queryId,
          reference,
          "upstream-private",
          "ndcdyn.interactivebrokers.com",
        ]
      ) {
        assert.equal(error.includes(value), false, error);
      }
      assert.deepEqual(writes, []);
    }
    return { requests, writes, logs, error, result, settledAt };
  } finally {
    globalThis.fetch = originalFetch;
    clock.uninstall();
  }
}

Deno.test("fixed endpoints, encoded credentials and reference, exact report bytes and handles", async () => {
  for (const extra of ["", "<url>https://elsewhere.example/</url>"]) {
    const { requests, writes, logs, result, error } = await run([
      success(extra),
      report,
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(logs, [
      "Submitting IBKR Flex Query",
      "Waiting for IBKR to generate the report",
      "Stored the IBKR Flex Query report",
    ]);
    assert.deepEqual(requests.map(({ time }) => time), [0, 7000]);
    for (const [index, request] of requests.entries()) {
      assert.equal(request.url.origin, "https://ndcdyn.interactivebrokers.com");
      assert.equal(
        request.url.pathname,
        "/AccountManagement/FlexWebService/" +
          (index === 0 ? "SendRequest" : "GetStatement"),
      );
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "manual");
      assert.deepEqual(Object.fromEntries(request.url.searchParams), {
        t: token,
        q: index === 0 ? queryId : reference,
        v: "3",
      });
    }
    assert.equal(writes.length, 1);
    assert.equal(writes[0].spec, "report");
    assert.equal(writes[0].name, "flex-report");
    assert.deepEqual(writes[0].bytes, encoder.encode(report));
    assert.deepEqual(result, {
      dataHandles: [{ name: writes[0].name, version: 1 }],
    });
  }
  assert.equal(model.files.report.contentType, "application/xml");
  assert.equal(model.files.report.lifetime, "infinite");
  assert.equal(model.files.report.garbageCollection, 7);
  assert.equal(model.globalArguments.shape.token.meta()?.sensitive, true);
  assert.equal(model.globalArguments.shape.queryId.meta()?.sensitive, true);
});

Deno.test("explicit dates and names are validated before submission", async () => {
  for (
    const [from, to, fd, td] of [
      ["2024-02-29", "2024-03-01", "20240229", "20240229"],
      ["2023-01-01", "2024-01-01", "20230101", "20231231"],
    ]
  ) {
    const { requests, error } = await run(
      [success(), failure("1019"), failure("1018"), report],
      {},
      { from, to },
    );
    assert.equal(error, undefined);
    assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
      t: token,
      q: queryId,
      v: "3",
      fd,
      td,
    });
    for (const request of requests.slice(1)) {
      assert.deepEqual(Object.fromEntries(request.url.searchParams), {
        t: token,
        q: reference,
        v: "3",
      });
    }
    assert.deepEqual(requests.map(({ time }) => time), [0, 7000, 14000, 75000]);
  }
  for (const artifactName of ["Account_01-daily.xml", "a".repeat(255)]) {
    assert.equal(
      (await run([success(), report], {}, { artifactName })).writes[0].name,
      artifactName,
    );
  }
  for (
    const args of [
      { from: "2024-02-29" },
      { to: "2024-03-01" },
      ...[
        ["2024-2-29", "2024-03-01"],
        ["2023-02-29", "2023-03-01"],
        ["2024-03-02", "2024-03-01"],
        ["2024-03-01", "2024-03-01"],
        ["2024-01-01", "2025-01-01"],
      ].map(([from, to]) => ({ from, to })),
      ...[
        "",
        42,
        "a".repeat(256),
        ".hidden",
        "name.",
        "white space",
        "name\n",
        "é",
        "path/name",
        "path\\name",
        "account:daily",
        "cOn.xml",
        "LpT9",
      ]
        .map((artifactName) => ({ artifactName })),
    ]
  ) {
    const outcome = await run([], {}, args);
    assert.match(outcome.error ?? "", /Arguments/);
    assert.equal(outcome.requests.length, 0);
  }
});

Deno.test("invalid globals fail before HTTP", async () => {
  for (
    const args of [
      { token: " " },
      { token: "" },
      { queryId: "" },
      { queryId: "123\n" },
      { queryId: "１２" },
      { maxPolls: 0 },
      { maxPolls: -2 },
      { maxPolls: 1.5 },
      { maxRetries: -1 },
      { maxRetries: 0.5 },
      { maxRetries: Number.MAX_SAFE_INTEGER + 1 },
      { fetchTimeoutSeconds: 0 },
      { requestTimeoutSeconds: 1.5 },
      { pollIntervalSeconds: -1 },
      { maxResponseBytes: 0 },
      { maxResponseBytes: 10.5 },
      { maxResponseBytes: Number.MAX_SAFE_INTEGER + 1 },
    ]
  ) {
    const outcome = await run([], args);
    assert.match(outcome.error ?? "", /Arguments/);
    assert.equal(outcome.requests.length, 0);
  }
  assert.equal(
    model.globalArguments.shape.maxResponseBytes.parse(undefined),
    10_000_000,
  );
});

Deno.test("submission rejects malformed XML, redirects, unexpected HTTP statuses and transport loss", async () => {
  for (
    const fixture of [
      "",
      "<FlexStatementResponse>",
      "<wrong/>",
      success() + "<second/>",
      success().replace("</Status>", "</Status><Status>Success</Status>"),
      success().replace("Success", "Unknown"),
      success().replace(/<ReferenceCode>.*<\/ReferenceCode>/, ""),
      success().replace(
        /<ReferenceCode>.*<\/ReferenceCode>/,
        "<ReferenceCode> </ReferenceCode>",
      ),
      success("<ReferenceCode>x</ReferenceCode>"),
      success("<ErrorCode/>"),
      failure("").replace("<ErrorCode></ErrorCode>", ""),
      failure("1003").replace(
        "</ErrorCode>",
        "</ErrorCode><ErrorCode>1003</ErrorCode>",
      ),
      failure("1003").replace(
        "</Status>",
        "</Status><ReferenceCode>x</ReferenceCode>",
      ),
      "<!DOCTYPE FlexStatementResponse>" + success(),
    ]
  ) {
    const outcome = await run([fixture]);
    assert.match(outcome.error ?? "", /invalid Flex XML/);
    assert.equal(outcome.requests.length, 1);
  }
  for (const status of [204, 302, 403, 503]) {
    const outcome = await run([
      () =>
        new Response(null, {
          status,
          headers: { Location: "https://elsewhere.example/" },
        }),
    ]);
    assert.equal(outcome.error, `SendRequest: HTTP ${status}`);
    assert.equal(outcome.requests.length, 1);
  }
  const outcome = await run([() => Promise.reject(new Error(token))]);
  assert.match(
    outcome.error ?? "",
    /SendRequest: HTTP request or response interrupted/,
  );
  assert.equal(outcome.requests.length, 1);
});

Deno.test("Flex codes have sanitized, operation-specific outcomes", async () => {
  const temporary = [1001, 1004, 1005, 1006, 1007, 1008, 1009, 1021];
  for (
    const code of [
      ...temporary,
      1003,
      1010,
      1011,
      1012,
      1013,
      1014,
      1015,
      1016,
      1017,
      1020,
      1025,
    ]
  ) {
    for (const prefix of [[], [success()]]) {
      const outcome = await run([...prefix, failure(String(code))]);
      assert.match(outcome.error ?? "", new RegExp(String(code)));
      assert.equal(
        outcome.error?.includes("temporary"),
        temporary.includes(code),
      );
      assert.equal(outcome.requests.length, prefix.length + 1);
    }
  }
  for (const prefix of [[], [success()]]) {
    const outcome = await run([
      ...prefix,
      failure("unrecognized-private-code"),
    ]);
    assert.match(outcome.error ?? "", /unrecognized IBKR failure$/);
    assert.equal(outcome.requests.length, prefix.length + 1);
  }
  const pending = await run([failure("1019")]);
  assert.match(pending.error ?? "", /1019/);
  assert.equal(pending.requests.length, 1);
});

Deno.test("retrieval rejects CSV, invalid XML and unexpected service responses", async () => {
  for (
    const [fixture, error] of [
      ["account,amount", /select XML/],
      ["<FlexQueryResponse>", /select XML/],
      ["<FlexStatementResponse", /invalid Flex XML/],
      [
        '<?xml version="1.0"?><!-- upstream --><FlexStatementResponse',
        /invalid Flex XML/,
      ],
      [
        '<?xml version="1.0"?><ibkr:FlexStatementResponse broken=>',
        /invalid Flex XML/,
      ],
      [success(), /invalid Flex XML/],
      [
        failure("1017").replace("</FlexStatementResponse>", ""),
        /invalid Flex XML/,
      ],
      [failure("1017").replace("1017", ""), /invalid Flex XML/],
    ] as const
  ) {
    const outcome = await run([success(), fixture]);
    assert.match(outcome.error ?? "", error);
    assert.equal(outcome.requests.length, 2);
  }
  const invalidEncoding = encoder.encode(failure("1017") + "x");
  invalidEncoding[invalidEncoding.length - 1] = 0xff;
  const invalidUtf8 = await run([
    success(),
    () => new Response(invalidEncoding),
  ]);
  assert.match(invalidUtf8.error ?? "", /invalid Flex XML/);
  assert.equal(invalidUtf8.requests.length, 2);

  const outcome = await run([success(), () =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(encoder.encode("<partial>"));
        },
        pull(stream) {
          stream.error(new Error(reference));
        },
      }),
    )]);
  assert.match(
    outcome.error ?? "",
    /GetStatement: HTTP request or response interrupted/,
  );
  assert.equal(outcome.requests.length, 2);
});

Deno.test("poll deadlines, count boundaries and cancellation", async () => {
  const polls = Array.from({ length: 17 }, (_, i) => (i + 1) * 7000);
  const pending = Array(17).fill(failure("1019"));
  const timeout = await run([success(), ...pending]);
  assert.equal(timeout.error, "IBKR fetch timeout");
  assert.equal(timeout.settledAt, 120_000);
  assert.deepEqual(timeout.requests.map(({ time }) => time), [0, ...polls]);
  const ready = await run([success(), ...pending.slice(1), report]);
  assert.equal(ready.error, undefined);
  assert.deepEqual(ready.requests.map(({ time }) => time), [0, ...polls]);
  const single = await run([success(), report], {
    maxPolls: 1,
    pollIntervalSeconds: 3,
  });
  assert.equal(single.error, undefined);
  assert.deepEqual(single.requests.map(({ time }) => time), [0, 3000]);
  const limited = await run([success(), failure("1019")], { maxPolls: 1 });
  assert.match(limited.error ?? "", /poll limit/);
  assert.equal(limited.requests.length, 2);
  assert.equal(limited.settledAt, 7000);
  const cancelled = await run([success(), report], {}, {}, 2000);
  assert.equal(cancelled.error, "IBKR fetch cancelled");
  assert.equal(cancelled.requests.length, 1);
});

Deno.test("throttle retry counts and backoff are scoped to an operation", async () => {
  const empty429 = () => new Response(null, { status: 429 });
  for (const prefix of [[], [success()]]) {
    const outcome = await run([...prefix, empty429, failure("1018")]);
    assert.match(outcome.error ?? "", /retry limit/);
    assert.equal(outcome.requests.length, prefix.length + 2);
    const attempts = outcome.requests.slice(-2);
    assert.equal(attempts[1].time - attempts[0].time, 61_000);
    assert.equal(attempts[0].url.href, attempts[1].url.href);
  }
  const retriedPoll = await run([success(), empty429, report], { maxPolls: 1 });
  assert.equal(retriedPoll.error, undefined);
  assert.deepEqual(retriedPoll.requests.map(({ time }) => time), [
    0,
    7000,
    68000,
  ]);
  const twoRetries = await run(
    [
      empty429,
      empty429,
      success(),
      empty429,
      empty429,
      failure("1019"),
      empty429,
      empty429,
      report,
    ],
    { maxRetries: 2, fetchTimeoutSeconds: 400, maxPolls: 2 },
  );
  assert.equal(twoRetries.error, undefined);
  assert.deepEqual(twoRetries.requests.map(({ time }) => time), [
    0,
    61000,
    122000,
    129000,
    190000,
    251000,
    258000,
    319000,
    380000,
  ]);
  for (
    const [settings, expected] of [
      [{ maxRetries: 0 }, /retry limit/],
      [{ fetchTimeoutSeconds: 61 }, /insufficient fetch time/],
      [{ fetchTimeoutSeconds: 60 }, /insufficient fetch time/],
    ] as const
  ) {
    const outcome = await run([empty429], settings);
    assert.match(outcome.error ?? "", expected);
    assert.equal(outcome.requests.length, 1);
    assert.equal(outcome.settledAt, 0);
  }
  const cancelled = await run([empty429], {}, {}, 1000);
  assert.equal(cancelled.error, "IBKR fetch cancelled");
  assert.equal(cancelled.requests.length, 1);
});

Deno.test("Retry-After extends throttle waits within the fetch deadline", async () => {
  const throttle = (header: string) => () =>
    new Response(null, { status: 429, headers: { "Retry-After": header } });
  for (
    const [header, delay] of [
      ["90", 90_000],
      [new Date(TEST_START + 90_000).toUTCString(), 89_958],
      ["30", 61_000],
      ["invalid", 61_000],
    ] as const
  ) {
    const outcome = await run([throttle(header), success(), report]);
    assert.equal(outcome.error, undefined);
    assert.deepEqual(outcome.requests.map(({ time }) => time), [
      0,
      delay,
      delay + 7_000,
    ]);
  }
  const outcome = await run([success(), throttle("120")]);
  assert.match(outcome.error ?? "", /insufficient fetch time/);
  assert.deepEqual(outcome.requests.map(({ time }) => time), [0, 7_000]);
  assert.deepEqual(outcome.logs, [
    "Submitting IBKR Flex Query",
    "Waiting for IBKR to generate the report",
  ]);
});

Deno.test("request timeout and caller cancellation abort response-body reads", async () => {
  const stalled = (signal: AbortSignal) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("<partial>"));
          signal.addEventListener(
            "abort",
            () => controller.error(new Error(token)),
            { once: true },
          );
        },
      }),
    );
  for (const prefix of [[], [success()]]) {
    const timeout = await run([...prefix, stalled], {
      requestTimeoutSeconds: 2,
    });
    assert.match(timeout.error ?? "", /request timeout/);
    assert.equal(timeout.requests.length, prefix.length + 1);
    const cancelled = await run(
      [...prefix, stalled],
      {},
      {},
      prefix.length ? 7500 : 500,
    );
    assert.equal(cancelled.error, "IBKR fetch cancelled");
    assert.equal(cancelled.requests.length, prefix.length + 1);
  }
  const totalTimeout = await run([success(), stalled], {
    fetchTimeoutSeconds: 8,
    requestTimeoutSeconds: 30,
  });
  assert.equal(totalTimeout.error, "IBKR fetch timeout");
  assert.equal(totalTimeout.settledAt, 8000);
  assert.equal(totalTimeout.requests.length, 2);
});

Deno.test("bounds streamed bytes and cancels unread HTTP bodies", async () => {
  const bytes = encoder.encode(report);
  const fixture =
    (body: Uint8Array, status: number, onCancel: () => void) => () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(body);
          },
          cancel: onCancel,
        }),
        { status },
      );

  for (const prefix of [[], [success()]]) {
    let cancelled = false;
    const result = await run([
      ...prefix,
      fixture(new Uint8Array(201), 200, () => cancelled = true),
    ], { maxResponseBytes: 200 });
    assert.match(result.error ?? "", /maxResponseBytes/);
    assert.equal(cancelled, true);
    assert.equal(result.requests.length, prefix.length + 1);
  }
  const submission =
    "<FlexStatementResponse><Status>Success</Status><ReferenceCode>R</ReferenceCode></FlexStatementResponse>";
  const padded = report + " ".repeat(submission.length - bytes.length);
  const limit = encoder.encode(padded).length;
  const exact = await run([submission, padded], { maxResponseBytes: limit });
  assert.deepEqual(exact.writes[0].bytes, encoder.encode(padded));
  const over = await run([submission, () =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(encoder.encode(padded));
          stream.enqueue(encoder.encode(" "));
          stream.close();
        },
      }),
    )], {
    maxResponseBytes: limit,
  });
  assert.match(over.error ?? "", /maxResponseBytes/);

  let unreadCancelled = false;
  const throttle = await run([
    fixture(bytes, 429, () => unreadCancelled = true),
  ], { maxRetries: 0 });
  assert.match(throttle.error ?? "", /retry limit/);
  assert.equal(unreadCancelled, true);
});
