import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { Hono } from "hono"

import {
  COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
  fitChatCompletionsPayloadToRequestLimits,
  limitChatCompletionsPromptImages,
} from "~/lib/chat-completions-images"
import { state } from "~/lib/state"
import { closeUsageStore } from "~/lib/token-usage"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  ContentPart,
  ImagePart,
  Message,
} from "~/lib/types/chat-completions"
import type { Model } from "~/lib/types/models"
import { completionRoutes } from "~/routes/chat-completions/route"
import {
  handleWithChatCompletions,
  messagesApiFlowDependencies,
  prepareCopilotChatCompletionsPayload,
} from "~/routes/messages/api-flows"
import { responsesRoutes } from "~/routes/responses/route"

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"

const makePngDataUrl = (seed: number): string =>
  `data:image/png;base64,${Buffer.from(`img-${seed}`).toString("base64")}`

const makeImagePart = (
  seed: number,
  cacheControl?: ImagePart["cache_control"],
): ImagePart => ({
  type: "image_url",
  image_url: { url: makePngDataUrl(seed) },
  ...(cacheControl ? { cache_control: cacheControl } : {}),
})

const countImageParts = (messages: Array<Message>): Array<string> =>
  messages.flatMap((message) =>
    Array.isArray(message.content) ?
      message.content.flatMap((part: ContentPart) =>
        part.type === "image_url" ? [part.image_url.url] : [],
      )
    : [],
  )

const createGeminiCarbonModel = (maxPromptImages = 10): Model => ({
  capabilities: {
    family: "gemini-4-carbon",
    limits: {
      max_context_window_tokens: 1_000_000,
      max_output_tokens: 64_000,
      max_prompt_tokens: 936_000,
      vision: {
        max_prompt_image_size: 3_145_728,
        max_prompt_images: maxPromptImages,
        supported_media_types: ["image/jpeg", "image/png", "image/webp"],
      },
    },
    object: "model_capabilities",
    supports: {
      parallel_tool_calls: true,
      reasoning_effort: ["low", "medium", "high"],
      streaming: true,
      tool_calls: true,
      vision: maxPromptImages > 0,
    },
    tokenizer: "o200k_base",
    type: "chat",
  },
  id: "gemini-4-carbon",
  model_picker_enabled: true,
  name: "Gemini 4 Carbon",
  object: "model",
  preview: false,
  supported_endpoints: ["/chat/completions"],
  vendor: "Google",
  version: "gemini-4-carbon",
})

const defaultCreateChatCompletions =
  messagesApiFlowDependencies.createChatCompletions
const originalFetch = globalThis.fetch
const originalCopilotToken = state.copilotToken
const originalModels = state.models
const originalVsCodeVersion = state.vsCodeVersion
const originalAccountType = state.accountType

beforeEach(async () => {
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()
  state.copilotToken = "test-copilot-token"
  state.vsCodeVersion = "1.100.0"
  state.accountType = "individual"
})

afterEach(async () => {
  messagesApiFlowDependencies.createChatCompletions =
    defaultCreateChatCompletions
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  state.copilotToken = originalCopilotToken
  state.models = originalModels
  state.vsCodeVersion = originalVsCodeVersion
  state.accountType = originalAccountType
  await closeUsageStore()
})

describe("limitChatCompletionsPromptImages", () => {
  test("leaves payload untouched when limit is absent, invalid, or not exceeded", () => {
    const userMessage: Message = {
      role: "user",
      content: [
        { type: "text", text: "compare" },
        makeImagePart(1),
        makeImagePart(2),
      ],
    }
    const messagesRef = [userMessage]
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: messagesRef,
    }

    expect(limitChatCompletionsPromptImages(payload, undefined)).toBe(0)
    expect(limitChatCompletionsPromptImages(payload, -1)).toBe(0)
    expect(limitChatCompletionsPromptImages(payload, 1.5)).toBe(0)
    expect(limitChatCompletionsPromptImages(payload, 2)).toBe(0)
    expect(payload.messages).toBe(messagesRef)
    expect(payload.messages[0]).toBe(userMessage)
  })

  test("replaces oldest excess images while keeping newest max_prompt_images intact", () => {
    const untouchedRecentMessage: Message = {
      role: "user",
      content: [{ type: "text", text: "latest" }, makeImagePart(12)],
    }
    const originalFirstMessage: Message = {
      role: "user",
      content: [
        { type: "text", text: "early batch" },
        makeImagePart(0, { type: "ephemeral" }),
        makeImagePart(1),
      ],
    }
    const messages: Array<Message> = [
      { role: "system", content: "system prompt" },
      originalFirstMessage,
      ...Array.from(
        { length: 10 },
        (_, idx): Message => ({
          role: "user",
          content: [
            { type: "text", text: `turn ${idx + 2}` },
            makeImagePart(idx + 2),
          ],
        }),
      ),
      untouchedRecentMessage,
    ]
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages,
    }

    const omitted = limitChatCompletionsPromptImages(payload, 10)

    expect(omitted).toBe(3)
    expect(countImageParts(payload.messages)).toEqual(
      Array.from({ length: 10 }, (_, idx) => makePngDataUrl(idx + 3)),
    )
    // Original input message array & content were not mutated in place
    expect(countImageParts([originalFirstMessage])).toHaveLength(2)
    expect(payload.messages.at(-1)).toBe(untouchedRecentMessage)

    expect(payload.messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "early batch" },
        {
          type: "text",
          text: "[omitted earlier image: model gemini-4-carbon allows at most 10 images per request]",
          cache_control: { type: "ephemeral" },
        },
        {
          type: "text",
          text: "[omitted earlier image: model gemini-4-carbon allows at most 10 images per request]",
        },
      ],
    })
    expect(payload.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "turn 2" },
        {
          type: "text",
          text: "[omitted earlier image: model gemini-4-carbon allows at most 10 images per request]",
        },
      ],
    })
  })

  test("formats singular and zero-image limit placeholders", () => {
    const singleLimitPayload: ChatCompletionsPayload = {
      model: "gpt-4o",
      messages: [
        {
          role: "user",
          content: [makeImagePart(1), makeImagePart(2)],
        },
      ],
    }
    expect(limitChatCompletionsPromptImages(singleLimitPayload, 1)).toBe(1)
    expect(singleLimitPayload.messages[0].content).toEqual([
      {
        type: "text",
        text: "[omitted earlier image: model gpt-4o allows at most 1 image per request]",
      },
      makeImagePart(2),
    ])

    const zeroLimitPayload: ChatCompletionsPayload = {
      model: "text-only-model",
      messages: [
        {
          role: "user",
          content: [makeImagePart(1)],
        },
      ],
    }
    expect(limitChatCompletionsPromptImages(zeroLimitPayload, 0)).toBe(1)
    expect(zeroLimitPayload.messages[0].content).toEqual([
      {
        type: "text",
        text: "[omitted image: model text-only-model does not accept image inputs]",
      },
    ])
  })
})

describe("fitChatCompletionsPayloadToRequestLimits", () => {
  test("omits individual oversized base64 images before enforcing max_prompt_images", () => {
    const exactBytesUrl = `data:image/png;base64,${Buffer.alloc(1024, 7).toString("base64")}`
    const overBytesUrl = `data:image/png;base64,${Buffer.alloc(1025, 9).toString("base64")}`
    const remoteUrl = "https://example.com/diagram.png"
    const rawTextDataUrl = "data:image/svg+xml,<svg></svg>"

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image_url",
              image_url: { url: overBytesUrl },
              cache_control: { type: "ephemeral" },
            },
            { type: "image_url", image_url: { url: exactBytesUrl } },
            { type: "image_url", image_url: { url: remoteUrl } },
            { type: "image_url", image_url: { url: rawTextDataUrl } },
          ],
        },
      ],
    }

    // 4 images initially, 1 exceeds maxPromptImageSize=1024 -> 3 remain, which fits maxPromptImages=3!
    const summary = fitChatCompletionsPayloadToRequestLimits(payload, {
      maxPromptImageSize: 1024,
      maxPromptImages: 3,
    })

    expect(summary.omittedOversizedImages).toBe(1)
    expect(summary.omittedExcessImages).toBe(0)
    expect(summary.omittedBudgetAttachments).toBe(0)
    expect(countImageParts(payload.messages)).toEqual([
      exactBytesUrl,
      remoteUrl,
      rawTextDataUrl,
    ])
    expect((payload.messages[0].content as Array<ContentPart>)[0]).toEqual({
      type: "text",
      text: "[omitted image: image size (1025 bytes) exceeds model gemini-4-carbon limit of 1024 bytes]",
      cache_control: { type: "ephemeral" },
    })
  })

  test("evicts oldest images and file attachments when <= max_prompt_images still exceeds maxRequestBytes", () => {
    const makeLargeDataUrl = (tag: string, byteCount: number): string => {
      const buf = Buffer.alloc(byteCount, tag.charCodeAt(0))
      return `data:image/png;base64,${buf.toString("base64")}`
    }

    const urls = Array.from({ length: 10 }, (_, idx) =>
      makeLargeDataUrl(String.fromCharCode(65 + idx), 450_000),
    )
    const pdfData = `data:application/pdf;base64,${Buffer.alloc(300_000, 0x50).toString("base64")}`

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "system", content: "system instructions" },
        {
          role: "user",
          content: [
            {
              type: "file",
              file: { file_data: pdfData, filename: "spec.pdf" },
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        ...urls.map(
          (url, idx): Message => ({
            role: "user",
            content: [
              { type: "text", text: `screenshot ${idx}` },
              { type: "image_url", image_url: { url } },
            ],
          }),
        ),
      ],
    }

    const rawBytesBefore = Buffer.byteLength(JSON.stringify(payload), "utf8")
    expect(rawBytesBefore).toBeGreaterThan(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )

    const summary = fitChatCompletionsPayloadToRequestLimits(payload, {
      maxPromptImageSize: 3_145_728,
      maxPromptImages: 10,
      maxRequestBytes: COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    })

    const rawBytesAfter = Buffer.byteLength(JSON.stringify(payload), "utf8")
    expect(rawBytesAfter).toBe(summary.finalRequestBytes)
    expect(rawBytesAfter).toBeLessThanOrEqual(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    expect(summary.omittedOversizedImages).toBe(0)
    expect(summary.omittedExcessImages).toBe(0)
    expect(summary.omittedBudgetAttachments).toBeGreaterThanOrEqual(2)
    expect(summary.truncatedMessages).toBe(0)

    // Oldest PDF and earliest screenshot(s) evicted; newest screenshots intact.
    expect((payload.messages[1].content as Array<ContentPart>)[0]).toEqual({
      type: "text",
      text: "[omitted earlier file attachment to keep request body within the Chat Completions size limit]",
      cache_control: { type: "ephemeral" },
    })
    const remainingUrls = countImageParts(payload.messages)
    expect(remainingUrls.length).toBeGreaterThanOrEqual(7)
    expect(remainingUrls.at(-1)).toBe(urls.at(-1))
  })

  test("skips replacing tiny images whose placeholder would increase byte length and truncates older tool outputs cleanly", () => {
    const tinyImagePart: ImagePart = {
      type: "image_url",
      image_url: { url: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" },
    }
    // Include surrogate pairs (emoji) right around the 512-char head boundary.
    const surrogateHeavyOutput =
      "A".repeat(511) + "🚀".repeat(600) + "TAIL_MARKER_END"

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "system", content: "keep full system instructions intact" },
        { role: "user", content: [tinyImagePart] },
        {
          role: "assistant",
          content: "",
          reasoning_opaque: "OPAQUE_THOUGHT_SIGNATURE_MUST_STAY",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "exec_command", arguments: '{"cmd":"ls"}' },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: surrogateHeavyOutput,
        },
        {
          role: "user",
          content: "ACTIVE_USER_PROMPT_MUST_NOT_BE_TRUNCATED",
        },
      ],
    }

    const summary = fitChatCompletionsPayloadToRequestLimits(payload, {
      maxPromptImages: 10,
      maxRequestBytes: 2_200,
    })

    const serialized = JSON.stringify(payload)
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(2_200)
    expect(summary.omittedBudgetAttachments).toBe(0)
    expect(summary.truncatedMessages).toBe(1)
    // Surrogate safety: no lone surrogates (U+FFFD when round-tripped through UTF-8).
    expect(Buffer.from(serialized, "utf8").toString("utf8")).not.toContain(
      "\uFFFD",
    )
    expect(payload.messages[0].content).toBe(
      "keep full system instructions intact",
    )
    expect(payload.messages[2].reasoning_opaque).toBe(
      "OPAQUE_THOUGHT_SIGNATURE_MUST_STAY",
    )
    expect(payload.messages[3].content).toContain("TAIL_MARKER_END")
    expect(payload.messages[4].content).toBe(
      "ACTIVE_USER_PROMPT_MUST_NOT_BE_TRUNCATED",
    )
  })

  test("falls back to minimal omission markers in pass 2 when head/tail previews still exceed tight budget", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "system", content: "sys" },
        { role: "tool", tool_call_id: "c1", content: "X".repeat(2_000) },
        { role: "tool", tool_call_id: "c2", content: "Y".repeat(2_000) },
        { role: "user", content: "summarize" },
      ],
    }

    const summary = fitChatCompletionsPayloadToRequestLimits(payload, {
      maxRequestBytes: 600,
    })

    expect(summary.finalRequestBytes).toBeLessThanOrEqual(600)
    expect(summary.truncatedMessages).toBe(2)
    expect(payload.messages[1].content).toBe(
      "[omitted earlier content to fit Chat Completions request size limit]",
    )
    expect(payload.messages[3].content).toBe("summarize")
  })

  test("truncates array-based text parts on moved tool-result user messages and active tool outputs when needed", () => {
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "system", content: "sys" },
        {
          role: "user",
          content: [
            { type: "text", text: "Tool result for call_prev:" },
            { type: "text", text: "M".repeat(2_000) },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_active",
              type: "function",
              function: { name: "exec_command", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_active",
          content: [{ type: "text", text: "Z".repeat(2_000) }],
        },
      ],
    }

    const summary = fitChatCompletionsPayloadToRequestLimits(payload, {
      maxRequestBytes: 900,
    })

    expect(summary.finalRequestBytes).toBeLessThanOrEqual(900)
    expect(summary.truncatedMessages).toBe(2)
    expect((payload.messages[1].content as Array<ContentPart>)[0]).toEqual({
      type: "text",
      text: "Tool result for call_prev:",
    })
  })

  test("preserves latest real user prompt and short/placeholder messages during tool-continuation truncation", () => {
    const oversizedImageUrl = `data:image/png;base64,${Buffer.alloc(1024, 5).toString("base64")}`
    const userPrompt =
      "Please inspect the verbose build output from exec_command and tell me which module failed to compile on arm64."
    const shortToolResult =
      '{"status":"ok","checkedFiles":12,"summary":"preliminary check passed cleanly"}'

    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "system", content: "You are Codex." },
        {
          role: "user",
          content: [
            { type: "text", text: "Tool result for call_img:" },
            { type: "image_url", image_url: { url: oversizedImageUrl } },
          ],
        },
        { role: "user", content: userPrompt },
        {
          role: "assistant",
          content: "Running checks...",
          tool_calls: [
            {
              id: "call_short",
              type: "function",
              function: { name: "check_env", arguments: "{}" },
            },
            {
              id: "call_huge",
              type: "function",
              function: { name: "exec_command", arguments: '{"cmd":"make"}' },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_short",
          content: shortToolResult,
        },
        {
          role: "tool",
          tool_call_id: "call_huge",
          content: "BUILD_LOG_LINE\n".repeat(400_000) + "FINAL_ARM64_ERROR",
        },
      ],
    }

    const summary = fitChatCompletionsPayloadToRequestLimits(payload, {
      maxPromptImageSize: 512,
      maxPromptImages: 10,
      maxRequestBytes: COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    })

    expect(summary.omittedOversizedImages).toBe(1)
    expect(summary.truncatedMessages).toBe(1)
    expect(summary.finalRequestBytes).toBeLessThanOrEqual(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    // Latest real user prompt must remain completely untouched.
    expect(payload.messages[2].content).toBe(userPrompt)
    // Oversized image diagnostic placeholder and short tool output (<= 844 chars) stay intact in Pass 1.
    expect((payload.messages[1].content as Array<ContentPart>)[1]).toEqual({
      type: "text",
      text: "[omitted image: image size (1024 bytes) exceeds model gemini-4-carbon limit of 512 bytes]",
    })
    expect(payload.messages[4].content).toBe(shortToolResult)
    expect(payload.messages[5].content).toContain("FINAL_ARM64_ERROR")
  })

  test("tolerates malformed untrusted image_url, text, and null message/part entries without throwing", () => {
    const malformedPayload = {
      model: "gemini-4-carbon",
      messages: [
        null,
        {
          role: "user",
          content: [
            null,
            { type: "image_url", url: "https://example.com/misplaced.png" },
            { type: "image_url", image_url: {} },
            { type: "text" },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_malformed",
          content: [
            null,
            { type: "text" },
            { type: "text", text: "V".repeat(2_000) },
          ],
        },
        {
          role: "user",
          content: [{ type: "text" }],
        },
      ],
    } as unknown as ChatCompletionsPayload

    const summary = fitChatCompletionsPayloadToRequestLimits(malformedPayload, {
      maxPromptImageSize: 1024,
      maxPromptImages: 10,
      maxRequestBytes: 700,
    })

    expect(summary.omittedOversizedImages).toBe(0)
    expect(summary.truncatedMessages).toBe(1)
    expect(summary.finalRequestBytes).toBeLessThanOrEqual(700)
  })
})

describe("Chat Completions prompt image limiting across gateway routes", () => {
  test("prepareCopilotChatCompletionsPayload trims excess images and still applies cache markers", () => {
    const model = createGeminiCarbonModel(2)
    const payload: ChatCompletionsPayload = {
      model: "gemini-4-carbon",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: [makeImagePart(1)] },
        { role: "user", content: [makeImagePart(2), makeImagePart(3)] },
      ],
    }

    const omitted = prepareCopilotChatCompletionsPayload(payload, model)

    expect(omitted).toBe(1)
    expect(countImageParts(payload.messages)).toEqual([
      makePngDataUrl(2),
      makePngDataUrl(3),
    ])
    expect(payload.messages[0].copilot_cache_control).toEqual({
      type: "ephemeral",
    })
    expect(payload.messages[2].copilot_cache_control).toEqual({
      type: "ephemeral",
    })
  })

  test("Codex /v1/responses -> Messages fallback -> Chat Completions succeeds with 13 view_image outputs on gemini-4-carbon", async () => {
    state.models = {
      object: "list",
      data: [createGeminiCarbonModel(10)],
    }

    let capturedUpstreamPayload: ChatCompletionsPayload | null = null
    const createChatCompletionsMock = mock(
      (payload: ChatCompletionsPayload): Promise<ChatCompletionResponse> => {
        capturedUpstreamPayload = payload
        return Promise.resolve({
          id: "chatcmpl-gemini",
          object: "chat.completion",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Verified latest 10 screenshots",
              },
              logprobs: null,
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 6,
            total_tokens: 126,
          },
        })
      },
    )
    messagesApiFlowDependencies.createChatCompletions =
      createChatCompletionsMock

    const app = new Hono()
    app.route("/v1/responses", responsesRoutes)

    const input: Array<Record<string, unknown>> = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Check screenshots" }],
      },
    ]
    for (let i = 0; i < 13; i++) {
      const callId = `call_img_${i}`
      input.push({
        type: "function_call",
        id: `fc_${i}`,
        call_id: callId,
        name: "view_image",
        arguments: JSON.stringify({ path: `/tmp/shot_${i}.png` }),
      })
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: [{ type: "input_image", image_url: makePngDataUrl(i) }],
      })
    }

    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.169.0",
      },
      body: JSON.stringify({
        model: "gemini-4-carbon",
        stream: false,
        input,
      }),
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { output_text: string }
    expect(body.output_text).toBe("Verified latest 10 screenshots")
    expect(createChatCompletionsMock).toHaveBeenCalledTimes(1)
    expect(capturedUpstreamPayload).not.toBeNull()

    const forwardedImages = countImageParts(capturedUpstreamPayload!.messages)
    expect(forwardedImages).toEqual(
      Array.from({ length: 10 }, (_, idx) => makePngDataUrl(idx + 3)),
    )
    const serializedMessages = JSON.stringify(capturedUpstreamPayload!.messages)
    expect(serializedMessages).toContain("Tool result for call_img_0:")
    expect(serializedMessages).toContain(
      "[omitted earlier image: model gemini-4-carbon allows at most 10 images per request]",
    )
  })

  test("handleWithChatCompletions logs warning when trimming excess images", async () => {
    const warnMock = mock(() => {})
    const logger = {
      debug: () => {},
      warn: warnMock,
      error: () => {},
    } as unknown as Parameters<typeof handleWithChatCompletions>[2]["logger"]

    let capturedPayload: ChatCompletionsPayload | null = null
    messagesApiFlowDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload): Promise<ChatCompletionResponse> => {
        capturedPayload = payload
        return Promise.resolve({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              logprobs: null,
              finish_reason: "stop",
            },
          ],
        })
      },
    )

    const response = await handleWithChatCompletions(
      {
        json: (data: unknown) => Response.json(data),
      } as Parameters<typeof handleWithChatCompletions>[0],
      {
        model: "gemini-4-carbon",
        max_tokens: 128,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: Buffer.from("img-0").toString("base64"),
                },
              },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: Buffer.from("img-1").toString("base64"),
                },
              },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: Buffer.from("img-2").toString("base64"),
                },
              },
            ],
          },
        ],
      },
      {
        logger,
        requestId: "req-1",
        selectedModel: createGeminiCarbonModel(2),
      },
    )

    expect(response.status).toBe(200)
    expect(warnMock).toHaveBeenCalledTimes(1)
    expect(countImageParts(capturedPayload!.messages)).toEqual([
      makePngDataUrl(1),
      makePngDataUrl(2),
    ])
  })

  test("top-level /v1/chat/completions trims excess images before forwarding to Copilot", async () => {
    state.models = {
      object: "list",
      data: [createGeminiCarbonModel(2)],
    }

    const fetchMock = mock(
      (_url: string | URL | Request, _init?: RequestInit) =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: "chatcmpl-direct",
              object: "chat.completion",
              created: 0,
              model: "gemini-4-carbon",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "direct ok" },
                  logprobs: null,
                  finish_reason: "stop",
                },
              ],
            }),
            { headers: { "content-type": "application/json" } },
          ),
        ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = new Hono()
    app.route("/v1/chat/completions", completionRoutes)

    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-carbon",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              makeImagePart(1),
              makeImagePart(2),
              makeImagePart(3),
            ],
          },
        ],
      }),
    })

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    const forwardedBody = JSON.parse((init as RequestInit).body as string) as {
      messages: Array<Message>
    }
    expect(countImageParts(forwardedBody.messages)).toEqual([
      makePngDataUrl(2),
      makePngDataUrl(3),
    ])
    expect(
      (init as RequestInit & { headers: Record<string, string> }).headers[
        "copilot-vision-request"
      ],
    ).toBe("true")
  })

  test("top-level /v1/chat/completions trims oversized individual images and over-budget payloads", async () => {
    const smallLimitModel = createGeminiCarbonModel(10)
    smallLimitModel.capabilities.limits.vision!.max_prompt_image_size = 512
    state.models = {
      object: "list",
      data: [smallLimitModel],
    }

    const fetchMock = mock(
      (_url: string | URL | Request, _init?: RequestInit) =>
        Promise.resolve(
          Response.json({
            id: "chatcmpl-size",
            object: "chat.completion",
            created: 0,
            model: "gemini-4-carbon",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "size ok" },
                logprobs: null,
                finish_reason: "stop",
              },
            ],
          }),
        ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = new Hono()
    app.route("/v1/chat/completions", completionRoutes)

    const overPerImageUrl = `data:image/png;base64,${Buffer.alloc(1024, 3).toString("base64")}`
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-carbon",
        stream: false,
        messages: [
          { role: "system", content: "sys" },
          {
            role: "tool",
            tool_call_id: "c_big",
            content: "T".repeat(COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES),
          },
          {
            role: "user",
            content: [
              { type: "text", text: "check" },
              { type: "image_url", image_url: { url: overPerImageUrl } },
            ],
          },
        ],
      }),
    })

    expect(response.status).toBe(200)
    const [, init] = fetchMock.mock.calls[0]
    const rawBody = (init as RequestInit).body as string
    expect(Buffer.byteLength(rawBody, "utf8")).toBeLessThanOrEqual(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    expect(rawBody).toContain(
      "exceeds model gemini-4-carbon limit of 512 bytes",
    )
  })

  test("top-level /v1/chat/completions forwards malformed image_url and text blocks to upstream instead of throwing HTTP 500", async () => {
    state.models = {
      object: "list",
      data: [createGeminiCarbonModel(10)],
    }

    const fetchMock = mock(() =>
      Promise.resolve(
        Response.json(
          {
            error: {
              message: "Invalid message content part",
              type: "invalid_request_error",
            },
          },
          { status: 400 },
        ),
      ),
    )
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    const app = new Hono()
    app.route("/v1/chat/completions", completionRoutes)

    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-carbon",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text" },
              { type: "image_url", url: "https://example.com/a.png" },
              { type: "image_url", image_url: {} },
            ],
          },
          {
            role: "tool",
            tool_call_id: "c_over",
            content: "Q".repeat(COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES),
          },
        ],
      }),
    })

    expect(response.status).toBe(400)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await response.json()).toEqual({
      error: {
        message: "Invalid message content part",
        type: "invalid_request_error",
      },
    })
  })

  test("Codex /v1/responses -> Messages fallback -> Chat Completions trims <=10 large screenshots to avoid upstream HTTP 413", async () => {
    state.models = {
      object: "list",
      data: [createGeminiCarbonModel(10)],
    }

    let forwardedBytes = 0
    let capturedUpstreamPayload: ChatCompletionsPayload | null = null
    messagesApiFlowDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload): Promise<ChatCompletionResponse> => {
        forwardedBytes = Buffer.byteLength(JSON.stringify(payload), "utf8")
        if (forwardedBytes > 5 * 1024 * 1024) {
          throw new Error(`Simulated upstream 413: ${forwardedBytes} bytes`)
        }
        capturedUpstreamPayload = payload
        return Promise.resolve({
          id: "chatcmpl-budget-ok",
          object: "chat.completion",
          created: 0,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Budget trimmed cleanly",
              },
              logprobs: null,
              finish_reason: "stop",
            },
          ],
        })
      },
    )

    const app = new Hono()
    app.route("/v1/responses", responsesRoutes)

    const input: Array<Record<string, unknown>> = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Audit UI screenshots" }],
      },
    ]
    // 10 screenshots of 450 KB raw (~600 KB base64 each -> ~6 MB total JSON, yet count == 10 <= max_prompt_images).
    for (let i = 0; i < 10; i++) {
      const callId = `call_shot_${i}`
      const url = `data:image/png;base64,${Buffer.alloc(450_000, i + 1).toString("base64")}`
      input.push({
        type: "function_call",
        id: `fc_shot_${i}`,
        call_id: callId,
        name: "view_image",
        arguments: JSON.stringify({ path: `/tmp/ui_${i}.png` }),
      })
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: [{ type: "input_image", image_url: url }],
      })
    }

    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-tui/0.169.0",
      },
      body: JSON.stringify({
        model: "gemini-4-carbon",
        stream: false,
        input,
      }),
    })

    expect(response.status).toBe(200)
    expect(forwardedBytes).toBeLessThanOrEqual(
      COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES,
    )
    expect(countImageParts(capturedUpstreamPayload!.messages).length).toBe(8)
  })

  test("Codex /v1/responses route normalizes residual upstream HTTP 413 into 400 context_length_exceeded", async () => {
    state.models = {
      object: "list",
      data: [createGeminiCarbonModel(10)],
    }

    const { HTTPError } = await import("~/lib/error")
    messagesApiFlowDependencies.createChatCompletions = mock(() =>
      Promise.reject(
        new HTTPError(
          "Failed to create chat completions",
          new Response("Request Entity Too Large", {
            status: 413,
            headers: { "x-request-id": "req-route-413" },
          }),
        ),
      ),
    )

    const app = new Hono()
    app.route("/v1/responses", responsesRoutes)

    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-tui/0.169.0",
      },
      body: JSON.stringify({
        model: "gemini-4-carbon",
        stream: true,
        input: [{ type: "message", role: "user", content: "huge single turn" }],
      }),
    })

    expect(response.status).toBe(400)
    expect(response.headers.get("x-request-id")).toBe("req-route-413")
    expect(await response.json()).toEqual({
      error: {
        message: "Request Entity Too Large",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    })
  })
})
