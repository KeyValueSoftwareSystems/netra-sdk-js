/**
 * Status indicating whether to continue or stop the conversation.
 */
export enum ConversationStatus {
  CONTINUE = "continue",
  STOP = "stop",
}

/**
 * Raw file metadata received from the backend.
 *
 * Contains a pre-signed download URL that the SDK uses to fetch the actual
 * file content. Instances are produced by parsing the `attachments` array
 * returned on each user message from the simulation API.
 */
export interface FileData {
  fileName: string;
  contentType: string;
  description?: string;
  downloadUrl: string;
}

/**
 * File after download and base64 encoding, delivered to the user task.
 *
 * The `data` field contains the raw file bytes encoded as a base64 ASCII
 * string.  Consumers should decode with `Buffer.from(data, "base64")` before
 * passing to an LLM or other downstream system.
 */
export interface ProcessedFile {
  fileName: string;
  contentType: string;
  description?: string;
  data: string;
}

/**
 * Represents a single item in a simulation run.
 */
export interface SimulationItem {
  runItemId: string;
  datasetItemId: string;
  message: string;
  turnId: string;
  files?: FileData[];
}

/**
 * Response from the conversation trigger API.
 */
export interface ConversationResponse {
  decision: string;
  reason?: string;
  nextTurnId?: string;
  nextUserMessage?: string;
  nextRunItemId?: string;
  nextFiles?: FileData[];
}

/**
 * Result returned from the user's task function.
 */
export interface TaskResult {
  message: string;
  sessionId: string;
  /**
   * Optional structured fields sent with the reply. Netra stores them on the turn's
   * `agentResponse` next to `message`. Put links to files the agent created under `files`
   * (`{ files: ["https://..."] }`): a multi-turn LLM judge gets every one of them, across the
   * conversation, as the built-in `{{agent_documents}}` variable, read as document text when
   * document parsing is on. Other fields are stored too, and judges see them in the turn's reply
   * inside `{{conversation}}`. Must be a JSON-serializable plain object without a `message` key.
   * The simulated user only ever sees `message`.
   */
  output?: Record<string, unknown>;
}

/**
 * Result of a single conversation execution.
 */
export interface ConversationResult {
  runItemId: string;
  success: boolean;
  error?: string;
  status?: string;
  finalTurnId?: string;
  turnId?: string;
}

/**
 * Overall simulation run result.
 */
export interface SimulationResult {
  success: boolean;
  completed: ConversationResult[];
  failed: ConversationResult[];
  totalItems: number;
}

