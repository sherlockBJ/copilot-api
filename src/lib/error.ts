import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"

export class HTTPError extends Error {
  response: Response

  constructor(message: string, response: Response) {
    super(message)
    this.response = response
  }
}

export class UpstreamHeadersTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`Upstream did not return headers within ${timeoutMs}ms`)
    this.name = "UpstreamHeadersTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

export class UpstreamStreamInactivityTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`Upstream stream was inactive for ${timeoutMs}ms`)
    this.name = "UpstreamStreamInactivityTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

export async function forwardError(
  c: Context,
  error: unknown,
): Promise<Response> {
  error = unwrapUpstreamHttpError(error)

  if (
    error instanceof UpstreamHeadersTimeoutError
    || error instanceof UpstreamStreamInactivityTimeoutError
  ) {
    consola.error("Error occurred:", error)
    return c.json(
      {
        error: {
          message: error.message,
          type: "upstream_timeout",
        },
      },
      504,
    )
  }

  if (c.req.raw.signal.aborted || isAbortError(error)) {
    return new Response(null, {
      status: 499,
      statusText: "Client Closed Request",
    })
  }

  consola.error("Error occurred:", error)

  if (error instanceof HTTPError) {
    copyDiagnosticUpstreamHeaders(c, error.response)

    const errorText = await error.response.text()
    let errorJson: unknown
    try {
      errorJson = JSON.parse(errorText)
    } catch {
      errorJson = errorText
    }
    consola.error("HTTP error:", errorJson)
    if (isUpstreamErrorResponse(errorJson)) {
      return c.json(errorJson, error.response.status as ContentfulStatusCode)
    }
    return c.json(
      {
        error: {
          message: errorText,
          type: "error",
        },
      },
      error.response.status as ContentfulStatusCode,
    )
  }

  return c.json(
    {
      error: {
        message: (error as Error).message,
        type: "error",
      },
    },
    500,
  )
}

export async function forwardResponsesError(
  c: Context,
  error: unknown,
): Promise<Response> {
  const unwrapped = unwrapUpstreamHttpError(error)
  if (
    !c.req.raw.signal.aborted
    && !isAbortError(unwrapped)
    && unwrapped instanceof HTTPError
    && unwrapped.response.status === 413
  ) {
    consola.error("Error occurred:", unwrapped)
    copyDiagnosticUpstreamHeaders(c, unwrapped.response)

    const errorText = await unwrapped.response.text()
    let errorJson: unknown
    try {
      errorJson = JSON.parse(errorText)
    } catch {
      errorJson = errorText
    }
    consola.error("HTTP error:", errorJson)

    const message = extractUpstreamErrorMessage(errorJson, errorText)
    return c.json(
      {
        error: {
          message,
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      },
      400,
    )
  }

  return await forwardError(c, unwrapped)
}

const unwrapUpstreamHttpError = (error: unknown): unknown =>
  error instanceof TypeError && error.cause instanceof HTTPError ?
    error.cause
  : error

const copyDiagnosticUpstreamHeaders = (
  c: Context,
  response: Response,
): void => {
  for (const [name, value] of response.headers) {
    const lowerName = name.toLowerCase()
    if (
      lowerName === "retry-after"
      || lowerName === "x-request-id"
      || lowerName === "x-oai-request-id"
      || (response.status === 429 && lowerName.startsWith("x-"))
    ) {
      c.header(name, value)
    }
  }
}

const extractUpstreamErrorMessage = (
  errorJson: unknown,
  errorText: string,
): string => {
  if (isUpstreamErrorResponse(errorJson)) {
    const rawMessage = errorJson.error.message
    if (typeof rawMessage === "string" && rawMessage.trim().length > 0) {
      return rawMessage.trim()
    }
  }

  const trimmed = errorText.trim()
  return trimmed.length > 0 ? trimmed : "Request Entity Too Large"
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError"

type UpstreamErrorResponse = Record<string, unknown> & {
  error: Record<string, unknown>
}

const isUpstreamErrorResponse = (
  value: unknown,
): value is UpstreamErrorResponse => {
  if (typeof value !== "object" || value === null || !("error" in value)) {
    return false
  }
  const error = value.error
  return typeof error === "object" && error !== null && !Array.isArray(error)
}
