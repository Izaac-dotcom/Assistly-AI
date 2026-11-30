function getGeminiErrorType(error) {
  const message = String(error?.message || "");
  const code = String(error?.code || error?.cause?.code || "");
  const status = Number(error?.status || error?.cause?.status || 0);

  const quotaExhausted =
    status === 429 ||
    /quota exceeded|billing|insufficient quota|resource exhausted/i.test(message);

  if (quotaExhausted) return "quota";

  const retryable =
    [500, 502, 503, 504].includes(status) ||
    /UNAVAILABLE|high demand|overloaded|temporarily unavailable/i.test(message) ||
    /UND_ERR_HEADERS_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN/i.test(code);

  return retryable ? "temporary" : "other";
}

function createGeminiRetry(generate, options = {}) {
  const maxAttempts = options.maxAttempts || 3;
  const sleep = options.sleep || (
    (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  );

  return async function generateContentWithRetry(request) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await generate(request);
      } catch (error) {
        if (getGeminiErrorType(error) !== "temporary" || attempt === maxAttempts) {
          throw error;
        }

        const delay = 1000 * (2 ** (attempt - 1));
        console.warn(
          `Gemini request failed (attempt ${attempt}/${maxAttempts}). Retrying in ${delay}ms.`
        );

        await sleep(delay);
      }
    }
  };
}

module.exports = { createGeminiRetry, getGeminiErrorType };
