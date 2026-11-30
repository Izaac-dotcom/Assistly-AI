const test = require("node:test");
const assert = require("node:assert/strict");
const { createGeminiRetry, getGeminiErrorType } = require("../geminiRetry");

test("retries a 503 and succeeds on the second attempt", async () => {
  let attempts = 0;
  const delays = [];

  const generate = async () => {
    attempts++;
    if (attempts === 1) {
      const error = new Error("Service unavailable");
      error.status = 503;
      throw error;
    }
    return "success";
  };

  const run = createGeminiRetry(generate, {
    sleep: async (ms) => delays.push(ms),
  });

  const result = await run({ prompt: "test" });

  assert.equal(result, "success");
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1000]);
});

test("stops after three consecutive 503 errors", async () => {
  let attempts = 0;
  const delays = [];

  const generate = async () => {
    attempts++;
    const error = new Error("Service unavailable");
    error.status = 503;
    throw error;
  };

  const run = createGeminiRetry(generate, {
    sleep: async (ms) => delays.push(ms),
  });

  await assert.rejects(run({ prompt: "test" }), {
    message: "Service unavailable",
  });

  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("does not retry quota errors", async () => {
  let attempts = 0;
  const delays = [];

  const generate = async () => {
    attempts++;
    throw new Error("Resource exhausted: quota exceeded");
  };

  const run = createGeminiRetry(generate, {
    sleep: async (ms) => delays.push(ms),
  });

  await assert.rejects(run({ prompt: "test" }), /quota exceeded/i);

  assert.equal(attempts, 1);
  assert.deepEqual(delays, []);
});
test("classifies quota errors", () => {
  const error = new Error("Resource exhausted");
  error.status = 429;
  assert.equal(getGeminiErrorType(error), "quota");
});

test("classifies temporary service and network errors", () => {
  const serviceError = new Error("Service unavailable");
  serviceError.status = 503;
  assert.equal(getGeminiErrorType(serviceError), "temporary");

  const networkError = new Error("Request failed");
  networkError.code = "ECONNRESET";
  assert.equal(getGeminiErrorType(networkError), "temporary");
});

test("classifies ordinary errors", () => {
  assert.equal(
    getGeminiErrorType(new Error("Invalid request")),
    "other"
  );
});
