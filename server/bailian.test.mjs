import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createBailianGateway } from "./bailian.mjs";

const ORIGIN = "https://training.example.test";
const TOKEN = "local-test-gateway-access-token";
const API_KEY = "mock-key-not-a-real-credential";
const ENV = {
  DASHSCOPE_API_KEY: API_KEY,
  DATABLOCKS_AI_ACCESS_TOKEN: TOKEN,
  DATABLOCKS_AI_ALLOWED_ORIGINS: ORIGIN,
  DASHSCOPE_ALLOWED_MODELS: "qwen-plus,qwen-flash",
};
const ROUTE = "/datablocks/api/bailian";
const HEADERS = {
  "Content-Type": "application/json",
  Origin: ORIGIN,
  Authorization: `Bearer ${TOKEN}`,
};
const TASK = {
  rubric: "Classify an ordinary customer service message.",
  labels: ["shipping", "account"],
  rows: [{ id: "sample-1", text: "Where is my package?" }],
};

function reply(suggestions, usage = { prompt_tokens: 30, completion_tokens: 10 }) {
  return Response.json({
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ suggestions }) } }],
    usage,
  });
}

function success(_url, options) {
  const prompt = JSON.parse(options.body);
  const { rows, labels } = JSON.parse(prompt.messages[1].content);
  return reply(
    rows
      .map(({ id }) =>
        labels
          ? { id, label: labels[0], reason: "Topic match.", confidence: 0.8 }
          : { id, answer: "Your package is in transit.", reason: "Responds to the request." },
      )
      .reverse(),
  );
}

async function runServer(t, { env = ENV, fetchImpl = success, now, pathPrefix = ROUTE } = {}) {
  const handle = createBailianGateway({ env, fetchImpl, now, pathPrefix });
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = (path) => `${base}${pathPrefix}${path}`;

  return {
    url,
    get: (path) => fetch(url(path)),
    post: (path, body, headerOverrides = {}, signal) =>
      fetch(url(path), {
        method: "POST",
        headers: { ...HEADERS, ...headerOverrides },
        body: JSON.stringify(body),
        signal,
      }),
  };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(body.error.code, code);
  return body;
}

test("announces disabled and enabled configurations without exposing credentials", async (t) => {
  const disabled = await runServer(t, { env: {} });
  const disabledStatus = await disabled.get("/status");
  assert.equal((await disabledStatus.json()).available, false);
  await expectError(await disabled.post("/annotate", TASK), 503, "not_configured");

  const enabled = await runServer(t);
  const status = await enabled.get("/status");
  assert.equal(status.headers.get("cache-control"), "no-store");
  assert.equal(status.headers.get("access-control-allow-origin"), null);
  const raw = await status.text();
  assert.ok(!raw.includes(API_KEY) && !raw.includes(TOKEN));
  const result = JSON.parse(raw);
  assert.equal(result.available, true);
  assert.deepEqual(result.models, ["qwen-plus", "qwen-flash"]);
  assert.deepEqual(result.maxRowsByFormat, { classification: 20, sft: 5 });
});

test("fails closed on insecure configuration and rejects forged origins or missing auth", async (t) => {
  const badConfigs = [
    { DATABLOCKS_AI_ALLOWED_ORIGINS: "*" },
    { DATABLOCKS_AI_ALLOWED_ORIGINS: "http://preview.example.test" },
    { DATABLOCKS_AI_ACCESS_TOKEN: API_KEY },
    { DATABLOCKS_AI_ACCESS_TOKEN: "too-short" },
    { DATABLOCKS_AI_DAILY_TOKEN_BUDGET: "invalid" },
    { DATABLOCKS_AI_MAX_CONCURRENT: "0" },
    { DASHSCOPE_ALLOWED_MODELS: "qwen-flash" },
    { DASHSCOPE_BASE_URL: "https://dashscope.aliyuncs.com.example.test/compatible-mode/v1" },
    { DASHSCOPE_BASE_URL: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" },
    { DASHSCOPE_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1?x=y" },
  ];
  for (const config of badConfigs) {
    const client = await runServer(t, { env: { ...ENV, ...config } });
    assert.equal((await (await client.get("/status")).json()).available, false);
  }

  const client = await runServer(t, {
    fetchImpl: () => assert.fail("unauthorized requests cannot reach the provider"),
  });
  await expectError(
    await client.post("/annotate", TASK, { Origin: `${ORIGIN}.invalid` }),
    403,
    "origin_denied",
  );
  await expectError(
    await client.post("/annotate", TASK, { Authorization: "" }),
    401,
    "access_denied",
  );
  await expectError(
    await client.post("/probe", {}, { Authorization: `Bearer ${API_KEY}` }),
    401,
    "access_denied",
  );
  await expectError(await client.get("/annotate"), 405, "method_not_allowed");
});

test("sends only projected request content and restores source order in validated labels", async (t) => {
  const workspaceEndpoint = "https://ws-test.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
  const client = await runServer(t, {
    env: { ...ENV, DASHSCOPE_BASE_URL: workspaceEndpoint },
    pathPrefix: "/custom/api/bailian",
    fetchImpl(url, options) {
      assert.equal(url, `${workspaceEndpoint}/chat/completions`);
      assert.equal(options.headers.Authorization, `Bearer ${API_KEY}`);
      assert.equal(options.redirect, "error");
      assert.ok(!options.body.includes(TOKEN) && !options.body.includes("private-field"));
      const prompt = JSON.parse(options.body);
      assert.equal(prompt.model, "qwen-flash");
      assert.equal(prompt.enable_thinking, false);
      assert.equal(prompt.stream, false);
      assert.deepEqual(prompt.response_format, { type: "json_object" });
      return success(url, options);
    },
  });

  const response = await client.post("/annotate", {
    ...TASK,
    model: "qwen-flash",
    rows: [...TASK.rows, { id: "sample-2", text: "Track my order", secret: "private-field" }],
    context: "private-field",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    model: "qwen-flash",
    format: "classification",
    suggestions: [
      { id: "sample-1", label: "shipping", reason: "Topic match.", confidence: 0.8 },
      { id: "sample-2", label: "shipping", reason: "Topic match.", confidence: 0.8 },
    ],
    usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
  });
});

test("drafts SFT and connects with synthetic input only", async (t) => {
  const inputs = [];
  const client = await runServer(t, {
    fetchImpl(url, options) {
      inputs.push(JSON.parse(JSON.parse(options.body).messages[1].content));
      return success(url, options);
    },
  });
  const probe = await client.post("/probe", { ...TASK, extra: "client field" });
  assert.equal(probe.status, 200);
  assert.equal((await probe.json()).ok, true);
  assert.deepEqual(inputs[0].labels, ["reachable"]);
  assert.doesNotMatch(JSON.stringify(inputs[0]), /sample-1|client field|package/);

  const annotate = await client.post("/annotate", { ...TASK, format: "sft" });
  assert.equal(annotate.status, 200);
  assert.ok(!Object.hasOwn(inputs[1], "labels"));
  assert.deepEqual((await annotate.json()).suggestions, [
    { id: "sample-1", answer: "Your package is in transit.", reason: "Responds to the request." },
  ]);
});

test("rejects oversized, malformed, duplicate, and unapproved requests before calling the provider", async (t) => {
  const client = await runServer(t, {
    fetchImpl: () => assert.fail("invalid input cannot reach the provider"),
  });
  await expectError(
    await client.post("/annotate", { ...TASK, model: "other" }),
    400,
    "invalid_input",
  );
  await expectError(await client.post("/annotate", { ...TASK, labels: [] }), 400, "invalid_input");
  await expectError(
    await client.post("/annotate", { ...TASK, rows: [TASK.rows[0], TASK.rows[0]] }),
    400,
    "invalid_input",
  );
  await expectError(
    await client.post("/annotate", { ...TASK, rows: [{ id: "a", text: "界".repeat(20_000) }] }),
    413,
    "payload_too_large",
  );
  await expectError(
    await client.post("/annotate", TASK, { "Content-Type": "text/plain" }),
    415,
    "unsupported_content_type",
  );
});

test("returns bounded normalized upstream errors and rejects incomplete suggestions", async (t) => {
  const fakeSecret = "sensitive provider response";
  const expected = [
    [new Response(fakeSecret, { status: 401 }), 502, "provider_auth"],
    [new Response(fakeSecret, { status: 403 }), 502, "provider_permission"],
    [new Response(fakeSecret, { status: 429 }), 429, "provider_rate_limit"],
    [new Response("x".repeat(131_073)), 502, "invalid_output"],
    [reply([]), 502, "invalid_output"],
    [
      reply([{ id: "sample-1", label: "invented", reason: fakeSecret, confidence: 0.6 }]),
      502,
      "invalid_output",
    ],
    [new Response(fakeSecret), 502, "invalid_output"],
  ];
  const client = await runServer(t, { fetchImpl: () => expected[0].shift() });
  while (expected.length) {
    const response = await client.post("/annotate", TASK);
    const [status, code] = expected.shift();
    const body = await expectError(response, status, code);
    assert.doesNotMatch(JSON.stringify(body), new RegExp(fakeSecret));
  }
});

test("charges conservative budget locally and resets per UTC day", async (t) => {
  let time = 0;
  const client = await runServer(t, {
    now: () => time,
    env: { ...ENV, DATABLOCKS_AI_DAILY_TOKEN_BUDGET: "50000" },
    fetchImpl: () =>
      reply([{ id: "sample-1", label: "shipping", reason: "Topic match", confidence: 0.8 }], {
        prompt_tokens: 30,
        completion_tokens: 99_970,
      }),
  });
  assert.equal((await client.post("/annotate", TASK)).status, 200);
  await expectError(await client.post("/annotate", TASK), 429, "gateway_budget");
  time += 86_400_001;
  assert.equal((await client.post("/annotate", TASK)).status, 200);
});

test("limits concurrency and requests per minute without introducing provider traffic", async (t) => {
  let time = 0;
  let start;
  let end;
  let calls = 0;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const held = new Promise((resolve) => {
    end = resolve;
  });
  const client = await runServer(t, {
    now: () => time,
    env: { ...ENV, DATABLOCKS_AI_REQUESTS_PER_MINUTE: "2", DATABLOCKS_AI_MAX_CONCURRENT: "1" },
    async fetchImpl(url, options) {
      calls += 1;
      start();
      await held;
      return success(url, options);
    },
  });

  const first = client.post("/annotate", TASK);
  await started;
  try {
    await expectError(await client.post("/annotate", TASK), 429, "gateway_busy");
  } finally {
    end();
  }
  assert.equal((await first).status, 200);
  assert.equal((await client.post("/annotate", TASK)).status, 200);
  await expectError(await client.post("/annotate", TASK), 429, "gateway_rate_limit");
  assert.equal(calls, 2);
  time += 60_001;
  assert.equal((await client.post("/annotate", TASK)).status, 200);
  assert.equal(calls, 3);
});

test("aborts timed-out requests and returns a retryable timeout result", async (t) => {
  const client = await runServer(t, {
    env: { ...ENV, DATABLOCKS_AI_REQUEST_TIMEOUT_MS: "25" },
    fetchImpl(_url, { signal }) {
      return new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  await expectError(await client.post("/annotate", TASK), 504, "provider_timeout");
});

test(
  "aborts inference on client disconnect and frees its concurrency slot",
  { timeout: 2_000 },
  async (t) => {
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    let calls = 0;
    const client = await runServer(t, {
      env: { ...ENV, DATABLOCKS_AI_MAX_CONCURRENT: "1" },
      fetchImpl(url, options) {
        calls += 1;
        if (calls > 1) return success(url, options);
        return new Promise((_, reject) => {
          options.signal.addEventListener(
            "abort",
            () => {
              stopped.resolve();
              reject(options.signal.reason);
            },
            { once: true },
          );
          started.resolve();
        });
      },
    });

    const controller = new AbortController();
    const first = assert.rejects(client.post("/annotate", TASK, {}, controller.signal), {
      name: "AbortError",
    });
    await started.promise;
    controller.abort();
    await first;
    await stopped.promise;
    assert.equal((await client.post("/annotate", TASK)).status, 200);
    assert.equal(calls, 2);
  },
);

test("counts streamed bytes without needing a content length", async (t) => {
  const client = await runServer(t, {
    fetchImpl: () => assert.fail("oversized streams cannot reach the provider"),
  });
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(30_000));
      controller.enqueue(new Uint8Array(30_000));
      controller.close();
    },
  });
  const response = await fetch(client.url("/annotate"), {
    method: "POST",
    headers: HEADERS,
    body,
    duplex: "half",
  });
  await expectError(response, 413, "payload_too_large");
});

test("pipeline generation only projects the instruction and shares the authenticated quota", async (t) => {
  const instruction = "脱敏邮箱，抽检 8 条。";
  const plan = {
    operations: [
      {
        type: "mask",
        redactEmail: true,
        redactPhone: false,
        redactIpv4: false,
        redactCredentials: false,
      },
    ],
    sampleSize: 8,
  };
  let sent;
  const client = await runServer(t, {
    env: { ...ENV, DATABLOCKS_AI_REQUESTS_PER_MINUTE: "1" },
    fetchImpl(_url, options) {
      sent = JSON.parse(options.body);
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(plan) } }],
        usage: { prompt_tokens: 75, completion_tokens: 40 },
      });
    },
  });
  await expectError(
    await client.post("/plan", { instruction }, { Authorization: "" }),
    401,
    "access_denied",
  );
  await expectError(
    await client.post("/plan", { instruction: "x".repeat(1201) }),
    400,
    "invalid_input",
  );
  await expectError(
    await client.post("/plan", { instruction, model: "other" }),
    400,
    "invalid_input",
  );
  assert.equal(sent, undefined);
  const response = await client.post("/plan", { ...TASK, instruction, model: "qwen-flash" });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(sent.messages[1].content), { instruction });
  assert.equal(sent.model, "qwen-flash");
  assert.deepEqual(await response.json(), {
    format: "pipeline",
    model: "qwen-flash",
    plan,
    usage: { inputTokens: 75, outputTokens: 40, totalTokens: 115 },
  });
  await expectError(await client.post("/annotate", TASK), 429, "gateway_rate_limit");
});

test("rejects untrusted pipeline output and omits raw provider content on errors", async (t) => {
  const client = await runServer(t, {
    fetchImpl: () =>
      Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                operations: [{ type: "script", code: "private-response" }],
              }),
            },
          },
        ],
      }),
  });
  const error = await expectError(
    await client.post("/plan", { instruction: "清洗" }),
    502,
    "invalid_output",
  );
  assert.doesNotMatch(JSON.stringify(error), /private-response/);
});
