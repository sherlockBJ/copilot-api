import { describe, expect, test } from "bun:test"
import { Hono } from "hono"

import {
  forwardError,
  forwardResponsesError,
  HTTPError,
  UpstreamHeadersTimeoutError,
  UpstreamStreamInactivityTimeoutError,
} from "~/lib/error"

const forward = (error: unknown, signal?: AbortSignal) => {
  const app = new Hono()
  app.get("/", (c) => forwardError(c, error))
  return app.request("/", { signal })
}

const forwardHttp = (response: Response) =>
  forward(new HTTPError("Upstream request failed", response))

const forwardResponses = (error: unknown, signal?: AbortSignal) => {
  const app = new Hono()
  app.post("/v1/responses", (c) => forwardResponsesError(c, error))
  return app.request("/v1/responses", { method: "POST", signal })
}

describe("upstream error forwarding", () => {
  test.each([
    {
      error: {
        type: "invalid_request_error",
        message: "Unsupported reasoning effort",
        code: "invalid_value",
        param: "reasoning.effort",
      },
    },
    {
      error: {
        type: "usage_limit_reached",
        message: "Usage limit reached",
        plan_type: "pro",
        resets_at: 1_800_000_000,
      },
    },
    {
      type: "error",
      error: { type: "rate_limit_error", message: "Too many requests" },
      request_id: "req-123",
    },
    { error: { code: "rate_limit_exceeded" } },
  ])("preserves the upstream structured error %j", async (body) => {
    const response = await forwardHttp(Response.json(body, { status: 429 }))

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual(body)
    expect(response.headers.get("retry-after")).toBeNull()
  })

  test.each([400, 401, 403, 429, 500, 502, 503])(
    "preserves retry advice and diagnostic headers for HTTP %i",
    async (status) => {
      const body = {
        error: { type: "server_error", message: "Upstream request failed" },
      }
      const response = await forwardHttp(
        Response.json(body, {
          status,
          headers: {
            "retry-after": "12",
            "x-request-id": "req-123",
            "x-oai-request-id": "oai-req-123",
            "set-cookie": "private=value",
          },
        }),
      )

      expect(response.status).toBe(status)
      expect(response.headers.get("retry-after")).toBe("12")
      expect(response.headers.get("x-request-id")).toBe("req-123")
      expect(response.headers.get("x-oai-request-id")).toBe("oai-req-123")
      expect(response.headers.get("set-cookie")).toBeNull()
      expect(await response.json()).toEqual(body)
    },
  )

  test("keeps private upstream headers out of authentication errors", async () => {
    const response = await forwardHttp(
      new Response("upstream denied", {
        status: 401,
        headers: {
          "set-cookie": "upstream-session=secret; Path=/",
          "www-authenticate": "Bearer realm=upstream",
          "x-upstream-private": "do-not-forward",
        },
      }),
    )

    expect(response.status).toBe(401)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("www-authenticate")).toBeNull()
    expect(response.headers.get("x-upstream-private")).toBeNull()
  })

  test("preserves HTTP-date retry advice", async () => {
    const retryAfter = "Wed, 01 Jan 2031 00:00:00 GMT"
    const response = await forwardHttp(
      Response.json(
        { error: { type: "server_error", message: "Service unavailable" } },
        { status: 503, headers: { "retry-after": retryAfter } },
      ),
    )

    expect(response.headers.get("retry-after")).toBe(retryAfter)
  })

  test.each([
    "upstream unavailable",
    "null",
    '{"error":"unavailable"}',
    '{"error":null}',
    '{"error":[]}',
  ])("keeps the fallback envelope for %s", async (body) => {
    const response = await forwardHttp(new Response(body, { status: 502 }))

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: { message: body, type: "error" },
    })
  })

  test.each([
    new UpstreamHeadersTimeoutError(1_000),
    new UpstreamStreamInactivityTimeoutError(2_000),
  ])("preserves timeout responses for %s", async (error) => {
    const response = await forward(error)

    expect(response.status).toBe(504)
    expect(await response.json()).toEqual({
      error: { message: error.message, type: "upstream_timeout" },
    })
  })

  test("preserves client cancellation responses", async () => {
    const controller = new AbortController()
    controller.abort()
    const response = await forward(new Error("Stopped"), controller.signal)

    expect(response.status).toBe(499)
    expect(await response.text()).toBe("")
  })

  test("preserves abort error responses", async () => {
    const error = new Error("Stopped")
    error.name = "AbortError"

    expect((await forward(error)).status).toBe(499)
  })

  test("preserves unexpected error responses", async () => {
    const response = await forward(new Error("Unexpected failure"))

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: { message: "Unexpected failure", type: "error" },
    })
  })

  test("unwraps Undici TypeError wrapping HTTPError", async () => {
    const wrapped = new TypeError("fetch failed", {
      cause: new HTTPError(
        "Failed to create chat completions",
        new Response("Bad Gateway", {
          status: 502,
          headers: { "x-request-id": "req-undici-502" },
        }),
      ),
    })

    const response = await forward(wrapped)
    expect(response.status).toBe(502)
    expect(response.headers.get("x-request-id")).toBe("req-undici-502")
    expect(await response.json()).toEqual({
      error: { message: "Bad Gateway", type: "error" },
    })
  })

  test("normalizes upstream HTTP 413 on Responses routes to 400 context_length_exceeded while preserving diagnostic headers", async () => {
    const plainResponse = await forwardResponses(
      new HTTPError(
        "Failed to create chat completions",
        new Response("Request Entity Too Large", {
          status: 413,
          headers: {
            "x-request-id": "req-413-plain",
            "set-cookie": "secret=1",
          },
        }),
      ),
    )

    expect(plainResponse.status).toBe(400)
    expect(plainResponse.headers.get("x-request-id")).toBe("req-413-plain")
    expect(plainResponse.headers.get("set-cookie")).toBeNull()
    expect(await plainResponse.json()).toEqual({
      error: {
        message: "Request Entity Too Large",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    })

    const jsonWrapped = new TypeError("fetch failed", {
      cause: new HTTPError(
        "Failed to create responses",
        Response.json(
          {
            error: {
              message: "Payload exceeds 5 MiB gateway limit",
              code: "request_too_large",
            },
          },
          {
            status: 413,
            headers: { "x-oai-request-id": "oai-413-json" },
          },
        ),
      ),
    })
    const structuredResponse = await forwardResponses(jsonWrapped)
    expect(structuredResponse.status).toBe(400)
    expect(structuredResponse.headers.get("x-oai-request-id")).toBe(
      "oai-413-json",
    )
    expect(await structuredResponse.json()).toEqual({
      error: {
        message: "Payload exceeds 5 MiB gateway limit",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    })

    // Non-Responses routes keep raw HTTP 413 status.
    const nonResponses413 = await forwardHttp(
      new Response("Request Entity Too Large", { status: 413 }),
    )
    expect(nonResponses413.status).toBe(413)
  })
})
