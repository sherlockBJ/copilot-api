import type {
  ChatCompletionsPayload,
  ContentPart,
  FilePart,
  ImagePart,
  Message,
  TextPart,
} from "~/lib/types/chat-completions"

// Leave 64 KiB headroom below GitHub Copilot's 5 MiB HTTP /chat/completions body limit.
export const COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES =
  5 * 1024 * 1024 - 64 * 1024

const DATA_URL_PREFIX = "data:"
const MOVED_TOOL_RESULT_PREFIX = "Tool result for "
const TRUNCATED_TEXT_HEAD_CHARS = 512
const TRUNCATED_TEXT_TAIL_CHARS = 256
const TRUNCATED_TEXT_ELLIPSIS =
  "\n...[omitted earlier content to fit Chat Completions request size limit]...\n"
const TRUNCATED_TEXT_MINIMAL_MARKER =
  "[omitted earlier content to fit Chat Completions request size limit]"

export interface ChatCompletionsRequestLimits {
  maxPromptImageSize?: number
  maxPromptImages?: number
  maxRequestBytes?: number
}

export interface ChatCompletionsPayloadTrimSummary {
  omittedOversizedImages: number
  omittedExcessImages: number
  omittedBudgetAttachments: number
  truncatedMessages: number
  finalRequestBytes: number
}

interface ImagePartLocation {
  messageIndex: number
  partIndex: number
  part: ImagePart
}

interface AttachmentPartLocation {
  messageIndex: number
  partIndex: number
  part: ImagePart | FilePart
}

class PayloadMessagesEditor {
  private readonly payload: ChatCompletionsPayload
  private nextMessages: Array<Message> | null = null
  private readonly clonedMessages = new Set<number>()
  private readonly clonedContents = new Map<number, Array<ContentPart>>()

  constructor(payload: ChatCompletionsPayload) {
    this.payload = payload
  }

  get messages(): Array<Message> {
    return this.nextMessages ?? this.payload.messages
  }

  replaceContentPart(
    messageIndex: number,
    partIndex: number,
    replacement: ContentPart,
  ): void {
    const nextContent = this.ensureClonedContent(messageIndex)
    nextContent[partIndex] = replacement
  }

  replaceMessageContent(
    messageIndex: number,
    content: Message["content"],
  ): void {
    const messages = this.ensureClonedMessages()
    const current = messages[messageIndex]
    if (this.clonedMessages.has(messageIndex)) {
      current.content = content
    } else {
      messages[messageIndex] = {
        ...current,
        content,
      }
      this.clonedMessages.add(messageIndex)
    }
    this.clonedContents.delete(messageIndex)
  }

  private ensureClonedMessages(): Array<Message> {
    if (!this.nextMessages) {
      this.nextMessages = [...this.payload.messages]
      this.payload.messages = this.nextMessages
    }
    return this.nextMessages
  }

  private ensureClonedContent(messageIndex: number): Array<ContentPart> {
    const existing = this.clonedContents.get(messageIndex)
    if (existing) {
      return existing
    }

    const messages = this.ensureClonedMessages()
    const currentMessage = messages[messageIndex]
    const currentContent =
      Array.isArray(currentMessage.content) ? currentMessage.content : []
    const nextContent = [...currentContent]
    if (this.clonedMessages.has(messageIndex)) {
      currentMessage.content = nextContent
    } else {
      messages[messageIndex] = {
        ...currentMessage,
        content: nextContent,
      }
      this.clonedMessages.add(messageIndex)
    }
    this.clonedContents.set(messageIndex, nextContent)
    return nextContent
  }
}

/**
 * Enforces Copilot Chat Completions per-model `max_prompt_images` limits by
 * replacing the oldest excess `image_url` parts with text placeholders while
 * keeping the most recent images intact.
 */
export const limitChatCompletionsPromptImages = (
  payload: ChatCompletionsPayload,
  maxPromptImages?: number,
): number => {
  if (
    typeof maxPromptImages !== "number"
    || !Number.isInteger(maxPromptImages)
    || maxPromptImages < 0
    || !isObjectRecord(payload)
    || !Array.isArray(payload.messages)
  ) {
    return 0
  }

  const editor = new PayloadMessagesEditor(payload)
  return omitExcessPromptImages(editor, payload.model, maxPromptImages)
}

/**
 * Fits a Copilot Chat Completions payload within per-image size limits,
 * per-request image count limits, and total UTF-8 JSON request body limits
 * while preserving system prompts, tool-call linkage, thought signatures,
 * and the newest attachments/context that fit.
 */
export const fitChatCompletionsPayloadToRequestLimits = (
  payload: ChatCompletionsPayload,
  limits: ChatCompletionsRequestLimits = {},
): ChatCompletionsPayloadTrimSummary => {
  const maxRequestBytes =
    limits.maxRequestBytes ?? COPILOT_CHAT_COMPLETIONS_MAX_REQUEST_BYTES
  if (!isObjectRecord(payload) || !Array.isArray(payload.messages)) {
    return {
      omittedOversizedImages: 0,
      omittedExcessImages: 0,
      omittedBudgetAttachments: 0,
      truncatedMessages: 0,
      finalRequestBytes: getJsonUtf8Bytes(payload),
    }
  }

  const editor = new PayloadMessagesEditor(payload)
  const omittedOversizedImages = omitOversizedPromptImages(
    editor,
    payload.model,
    limits.maxPromptImageSize,
  )
  const omittedExcessImages =
    (
      typeof limits.maxPromptImages === "number"
      && Number.isInteger(limits.maxPromptImages)
      && limits.maxPromptImages >= 0
    ) ?
      omitExcessPromptImages(editor, payload.model, limits.maxPromptImages)
    : 0

  let currentBytes = getJsonUtf8Bytes(payload)
  if (
    typeof maxRequestBytes !== "number"
    || !Number.isInteger(maxRequestBytes)
    || maxRequestBytes <= 0
    || currentBytes <= maxRequestBytes
  ) {
    return {
      omittedOversizedImages,
      omittedExcessImages,
      omittedBudgetAttachments: 0,
      truncatedMessages: 0,
      finalRequestBytes: currentBytes,
    }
  }

  const attachmentResult = omitOldestAttachmentsForByteBudget(
    editor,
    currentBytes,
    maxRequestBytes,
  )
  currentBytes = attachmentResult.currentBytes

  let truncatedMessages = 0
  if (currentBytes > maxRequestBytes) {
    const textResult = truncateHistoricalTextForByteBudget(
      editor,
      currentBytes,
      maxRequestBytes,
    )
    truncatedMessages = textResult.truncatedMessages
  }

  const finalRequestBytes =
    attachmentResult.omittedCount > 0 || truncatedMessages > 0 ?
      getJsonUtf8Bytes(payload)
    : currentBytes

  return {
    omittedOversizedImages,
    omittedExcessImages,
    omittedBudgetAttachments: attachmentResult.omittedCount,
    truncatedMessages,
    finalRequestBytes,
  }
}

const omitOversizedPromptImages = (
  editor: PayloadMessagesEditor,
  model: string,
  maxPromptImageSize: number | undefined,
): number => {
  if (
    typeof maxPromptImageSize !== "number"
    || !Number.isFinite(maxPromptImageSize)
    || maxPromptImageSize <= 0
  ) {
    return 0
  }

  let omitted = 0
  for (const { messageIndex, partIndex, part } of collectImagePartLocations(
    editor.messages,
  )) {
    const rawUrl =
      isObjectRecord(part.image_url) && typeof part.image_url.url === "string" ?
        part.image_url.url
      : undefined
    if (rawUrl === undefined) {
      continue
    }

    const decodedBytes = getDataUrlDecodedByteLength(rawUrl)
    if (decodedBytes === undefined || decodedBytes <= maxPromptImageSize) {
      continue
    }

    editor.replaceContentPart(
      messageIndex,
      partIndex,
      createOversizedPromptImagePart(
        part,
        model,
        decodedBytes,
        maxPromptImageSize,
      ),
    )
    omitted += 1
  }

  return omitted
}

const omitExcessPromptImages = (
  editor: PayloadMessagesEditor,
  model: string,
  maxPromptImages: number,
): number => {
  const imageLocations = collectImagePartLocations(editor.messages)
  const excessCount = imageLocations.length - maxPromptImages
  if (excessCount <= 0) {
    return 0
  }

  for (let i = 0; i < excessCount; i++) {
    const { messageIndex, partIndex, part } = imageLocations[i]
    editor.replaceContentPart(
      messageIndex,
      partIndex,
      createOmittedPromptImagePart(part, model, maxPromptImages),
    )
  }

  return excessCount
}

const omitOldestAttachmentsForByteBudget = (
  editor: PayloadMessagesEditor,
  initialBytes: number,
  maxRequestBytes: number,
): { currentBytes: number; omittedCount: number } => {
  let currentBytes = initialBytes
  let omittedCount = 0

  for (const {
    messageIndex,
    partIndex,
    part,
  } of collectAttachmentPartLocations(editor.messages)) {
    if (currentBytes <= maxRequestBytes) {
      break
    }

    const replacement = createBudgetOmittedAttachmentPart(part)
    const oldBytes = getJsonUtf8Bytes(part)
    const newBytes = getJsonUtf8Bytes(replacement)
    if (newBytes >= oldBytes) {
      continue
    }

    editor.replaceContentPart(messageIndex, partIndex, replacement)
    currentBytes -= oldBytes - newBytes
    omittedCount += 1
  }

  return { currentBytes, omittedCount }
}

const truncateHistoricalTextForByteBudget = (
  editor: PayloadMessagesEditor,
  initialBytes: number,
  maxRequestBytes: number,
): { currentBytes: number; truncatedMessages: number } => {
  let currentBytes = initialBytes
  const touchedIndices = new Set<number>()
  const candidateIndices = selectTextTruncationCandidateIndices(editor.messages)

  // Pass 1: preserve head/tail previews on truncated messages whenever possible.
  for (const messageIndex of candidateIndices) {
    if (currentBytes <= maxRequestBytes) {
      break
    }

    const savedBytes = truncateSingleMessageContent(
      editor,
      messageIndex,
      editor.messages[messageIndex],
      currentBytes - maxRequestBytes,
      true,
    )
    if (savedBytes > 0) {
      currentBytes -= savedBytes
      touchedIndices.add(messageIndex)
    }
  }

  // Pass 2: if previews still exceed maxRequestBytes, collapse oldest candidates
  // down to the minimal omission marker until within budget.
  if (currentBytes > maxRequestBytes) {
    for (const messageIndex of candidateIndices) {
      if (currentBytes <= maxRequestBytes) {
        break
      }

      const savedBytes = truncateSingleMessageContent(
        editor,
        messageIndex,
        editor.messages[messageIndex],
        currentBytes - maxRequestBytes,
        false,
      )
      if (savedBytes > 0) {
        currentBytes -= savedBytes
        touchedIndices.add(messageIndex)
      }
    }
  }

  return { currentBytes, truncatedMessages: touchedIndices.size }
}

const selectTextTruncationCandidateIndices = (
  messages: Array<Message>,
): Array<number> => {
  const activeTailStart = findActiveTailStartIndex(messages)
  const latestRealUserIndex = findLatestRealUserIndex(messages)
  const earlierToolIndices: Array<number> = []
  const earlierConversationalIndices: Array<number> = []
  const activeToolIndices: Array<number> = []

  for (const [index, message] of messages.entries()) {
    if (!isObjectRecord(message)) {
      continue
    }
    if (
      message.role === "system"
      || message.role === "developer"
      || index === latestRealUserIndex
    ) {
      continue
    }

    const isToolLike =
      message.role === "tool" || isMovedToolResultUserMessage(message)
    if (index < activeTailStart) {
      if (isToolLike) {
        earlierToolIndices.push(index)
      } else {
        earlierConversationalIndices.push(index)
      }
    } else if (isToolLike) {
      activeToolIndices.push(index)
    }
  }

  return [
    ...earlierToolIndices,
    ...activeToolIndices,
    ...earlierConversationalIndices,
  ]
}

const findActiveTailStartIndex = (messages: Array<Message>): number => {
  if (messages.length === 0) {
    return 0
  }

  const lastIndex = messages.length - 1
  const lastMessage = messages[lastIndex]
  if (isRealUserMessage(lastMessage)) {
    return lastIndex
  }

  for (let index = lastIndex; index >= 0; index--) {
    const candidate = messages[index]
    if (isObjectRecord(candidate) && candidate.role === "assistant") {
      return Math.min(lastIndex, index + 1)
    }
  }

  return lastIndex
}

const findLatestRealUserIndex = (messages: Array<Message>): number => {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isRealUserMessage(messages[index])) {
      return index
    }
  }

  return -1
}

const isRealUserMessage = (message: Message): boolean =>
  isObjectRecord(message)
  && message.role === "user"
  && !isMovedToolResultUserMessage(message)

const isMovedToolResultUserMessage = (message: Message): boolean => {
  if (
    !isObjectRecord(message)
    || message.role !== "user"
    || !Array.isArray(message.content)
  ) {
    return false
  }

  const firstPart = message.content[0]
  return (
    isTextContentPart(firstPart)
    && firstPart.text.startsWith(MOVED_TOOL_RESULT_PREFIX)
  )
}

const truncateSingleMessageContent = (
  editor: PayloadMessagesEditor,
  messageIndex: number,
  message: Message,
  neededBytes: number,
  allowPreview: boolean,
): number => {
  if (!isObjectRecord(message)) {
    return 0
  }

  if (typeof message.content === "string") {
    const shrunk = shrinkTextForBudget(
      message.content,
      neededBytes,
      allowPreview,
    )
    if (!shrunk) {
      return 0
    }
    editor.replaceMessageContent(messageIndex, shrunk.nextText)
    return shrunk.savedBytes
  }

  if (!Array.isArray(message.content)) {
    return 0
  }

  let totalSaved = 0
  for (const [partIndex, part] of message.content.entries()) {
    if (totalSaved >= neededBytes) {
      break
    }
    if (!isTextContentPart(part)) {
      continue
    }

    const shrunk = shrinkTextForBudget(
      part.text,
      neededBytes - totalSaved,
      allowPreview,
    )
    if (!shrunk) {
      continue
    }

    editor.replaceContentPart(messageIndex, partIndex, {
      ...part,
      text: shrunk.nextText,
    })
    totalSaved += shrunk.savedBytes
  }

  return totalSaved
}

const shrinkTextForBudget = (
  text: string,
  _neededBytes: number,
  allowPreview: boolean,
): { nextText: string; savedBytes: number } | null => {
  const originalBytes = getJsonUtf8Bytes(text)
  const minimalBytes = getJsonUtf8Bytes(TRUNCATED_TEXT_MINIMAL_MARKER)
  if (originalBytes <= minimalBytes) {
    return null
  }

  if (allowPreview) {
    if (
      text.length
      <= TRUNCATED_TEXT_HEAD_CHARS
        + TRUNCATED_TEXT_TAIL_CHARS
        + TRUNCATED_TEXT_ELLIPSIS.length
    ) {
      return null
    }

    const previewText =
      sliceSafeUtf16Head(text, TRUNCATED_TEXT_HEAD_CHARS)
      + TRUNCATED_TEXT_ELLIPSIS
      + sliceSafeUtf16Tail(text, TRUNCATED_TEXT_TAIL_CHARS)
    const previewBytes = getJsonUtf8Bytes(previewText)
    if (previewBytes >= originalBytes) {
      return null
    }

    return {
      nextText: previewText,
      savedBytes: originalBytes - previewBytes,
    }
  }

  return {
    nextText: TRUNCATED_TEXT_MINIMAL_MARKER,
    savedBytes: originalBytes - minimalBytes,
  }
}

const sliceSafeUtf16Head = (value: string, maxChars: number): string => {
  if (value.length <= maxChars) {
    return value
  }
  let end = maxChars
  const prevCode = value.charCodeAt(end - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    end -= 1
  }
  return value.slice(0, end)
}

const sliceSafeUtf16Tail = (value: string, maxChars: number): string => {
  if (value.length <= maxChars) {
    return value
  }
  let start = value.length - maxChars
  const startCode = value.charCodeAt(start)
  if (startCode >= 0xdc00 && startCode <= 0xdfff) {
    start += 1
  }
  return value.slice(start)
}

const collectImagePartLocations = (
  messages: Array<Message>,
): Array<ImagePartLocation> => {
  const locations: Array<ImagePartLocation> = []

  for (const [messageIndex, message] of messages.entries()) {
    if (!isObjectRecord(message) || !Array.isArray(message.content)) {
      continue
    }

    for (const [partIndex, part] of message.content.entries()) {
      if (isImageContentPart(part)) {
        locations.push({ messageIndex, partIndex, part })
      }
    }
  }

  return locations
}

const collectAttachmentPartLocations = (
  messages: Array<Message>,
): Array<AttachmentPartLocation> => {
  const locations: Array<AttachmentPartLocation> = []

  for (const [messageIndex, message] of messages.entries()) {
    if (!isObjectRecord(message) || !Array.isArray(message.content)) {
      continue
    }

    for (const [partIndex, part] of message.content.entries()) {
      if (isImageContentPart(part) || isFileContentPart(part)) {
        locations.push({ messageIndex, partIndex, part })
      }
    }
  }

  return locations
}

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const isTextContentPart = (part: unknown): part is TextPart =>
  isObjectRecord(part) && part.type === "text" && typeof part.text === "string"

const isImageContentPart = (part: unknown): part is ImagePart =>
  isObjectRecord(part) && part.type === "image_url"

const isFileContentPart = (part: unknown): part is FilePart =>
  isObjectRecord(part) && part.type === "file"

const getDataUrlDecodedByteLength = (url: string): number | undefined => {
  if (!url.startsWith(DATA_URL_PREFIX)) {
    return undefined
  }

  const commaIndex = url.indexOf(",")
  if (commaIndex === -1) {
    return undefined
  }

  const header = url.slice(DATA_URL_PREFIX.length, commaIndex).toLowerCase()
  const rawBody = url.slice(commaIndex + 1)
  if (header.endsWith(";base64") || header.includes(";base64;")) {
    const cleanBody =
      /\s/u.test(rawBody) ? rawBody.replace(/\s+/gu, "") : rawBody
    const padding =
      cleanBody.endsWith("==") ? 2
      : cleanBody.endsWith("=") ? 1
      : 0
    return Math.max(0, Math.floor((cleanBody.length * 3) / 4) - padding)
  }

  return Buffer.byteLength(rawBody, "utf8")
}

const getJsonUtf8Bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value) ?? "", "utf8")

const createOversizedPromptImagePart = (
  part: ImagePart,
  model: string,
  decodedBytes: number,
  maxPromptImageSize: number,
): TextPart => ({
  type: "text",
  text: `[omitted image: image size (${decodedBytes} bytes) exceeds model ${model} limit of ${maxPromptImageSize} bytes]`,
  ...(part.cache_control ? { cache_control: part.cache_control } : {}),
})

const createOmittedPromptImagePart = (
  part: ImagePart,
  model: string,
  maxPromptImages: number,
): TextPart => ({
  type: "text",
  text:
    maxPromptImages === 0 ?
      `[omitted image: model ${model} does not accept image inputs]`
    : `[omitted earlier image: model ${model} allows at most ${maxPromptImages} image${maxPromptImages === 1 ? "" : "s"} per request]`,
  ...(part.cache_control ? { cache_control: part.cache_control } : {}),
})

const createBudgetOmittedAttachmentPart = (
  part: ImagePart | FilePart,
): TextPart => ({
  type: "text",
  text:
    part.type === "image_url" ?
      "[omitted earlier image to keep request body within the Chat Completions size limit]"
    : "[omitted earlier file attachment to keep request body within the Chat Completions size limit]",
  ...(part.cache_control ? { cache_control: part.cache_control } : {}),
})
