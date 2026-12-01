import { createRoute, z } from "@hono/zod-openapi";
import { routeAgentRequest } from "agents";
import type { Context } from "hono";
import { type ApiApp, type ApiEnv, jsonOf, keepForward, refusals } from "../api/app";
import {
  AttachmentSchema,
  NumberFormatSchema,
  SheetPivotSchema,
  UserListSchema,
  OkSchema,
  SessionMetaSchema,
  TaskSchema,
  TranscriptPageSchema,
} from "../api/schemas";
import { jsonError } from "../worker/http";
import { SessionParams } from "./sessions";

/**
 * `/agents/session-agent/{sessionId}/…`: talking to one session. The session object
 * answers these itself; the Worker validates and documents them, then hands the request
 * on untouched. The gate has already checked the caller may use the session.
 *
 * Only these are reachable from outside. The object's other routes (export, import,
 * channel deliveries, destroy) are the Worker's own and are called directly.
 */

/**
 * Hand the original request to the session object. Its answer is the object's to shape,
 * so it is passed back as it is rather than checked against the route's schema here:
 * typed as `never`, which every route's response type accepts.
 */
async function forward(c: Context<ApiEnv>): Promise<never> {
  const res = await routeAgentRequest(c.var.forward, c.env);
  return (res ?? jsonError("not found", 404)) as never;
}

/** Every session-object answer carries `_meta` beside its body. */
const withMeta = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ ...shape, _meta: SessionMetaSchema });

const FileParams = SessionParams.extend({
  fileId: z.string().openapi({ param: { name: "fileId", in: "path" } }),
});

const sse = (description: string) => ({
  description,
  content: { "text/event-stream": { schema: z.string() } },
});

const EVENTS =
  "Server-sent events, each `data: {json}`: `delta` (text), `tool` and `tool_done` (tool calls), `usage`, `error`, then the end of the stream.";

const tag = ["Messages"];
const middleware = [keepForward];

/** A caller's choices for its own message; see `CALLER_KEY_HEADER` in agent.ts. */
const CallerKeyHeaders = z.object({
  "x-openrouter-key": z.string().optional().openapi({
    description:
      "An OpenRouter key to pay for this message with, instead of the agent's own key. Used for this turn only and never stored; without it the agent's key is used.",
  }),
  "x-time-zone": z.string().optional().openapi({
    description:
      "The sender's IANA time zone, e.g. Asia/Kolkata. An agent with no time zone of its own adopts it, and stamps messages with the local date and time from then on.",
  }),
  "x-mcp-servers": z.string().optional().openapi({
    description:
      "Comma-separated MCP server names: this message may use only these of the agent's enabled servers (none, if it names none of them). For this turn only; without it every enabled server is offered.",
  }),
});

const chat = createRoute({
  method: "post",
  path: "/agents/session-agent/{sessionId}/chat",
  tags: tag,
  summary: "Send a message and wait for the whole reply",
  middleware,
  request: {
    params: SessionParams,
    headers: CallerKeyHeaders,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({ message: z.string() })
            .openapi({ example: { message: "Hello, who are you?" } }),
        },
      },
    },
  },
  responses: { 200: jsonOf(withMeta({ reply: z.string() })), ...refusals(400, 404) },
});

const stream = createRoute({
  method: "post",
  path: "/agents/session-agent/{sessionId}/stream",
  tags: tag,
  summary: "Send a message and stream the reply",
  description: EVENTS,
  middleware,
  request: {
    params: SessionParams,
    headers: CallerKeyHeaders,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              message: z.string(),
              retry: z
                .boolean()
                .optional()
                .openapi({ description: "Answer the last message again." }),
            })
            .openapi({ example: { message: "Hello, who are you?" } }),
        },
      },
    },
  },
  responses: { 200: sse("The reply, as it is written."), ...refusals(400, 404) },
});

const messages = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/messages",
  tags: tag,
  summary: "Read the transcript, newest page first",
  middleware,
  request: {
    params: SessionParams,
    query: z.object({
      limit: z.string().optional().openapi({ description: "Page size." }),
      before: z
        .string()
        .optional()
        .openapi({ description: "A message id: the page that ends before it." }),
    }),
  },
  responses: {
    200: jsonOf(TranscriptPageSchema.extend({ _meta: SessionMetaSchema })),
    ...refusals(404),
  },
});

const summary = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/summary",
  tags: tag,
  summary: "Message count, token use and cost so far",
  middleware,
  request: { params: SessionParams },
  responses: {
    200: jsonOf(
      withMeta({
        session: z.string(),
        messages: z.number(),
        llm: z.object({
          model: z.string(),
          prompt_tokens: z.number(),
          completion_tokens: z.number(),
          cost_usd: z.number(),
        }),
        tasks: z.array(TaskSchema),
        files: z
          .number()
          .openapi({ description: "Files in the chat: sent uploads and made files." }),
        lists: z.number().openapi({
          description: "The owner's lists, shown beside the files. 0 while User lists is off.",
        }),
        sqlite_bytes: z.number(),
        sub_agents: z.number(),
      })
    ),
    ...refusals(404),
  },
});

const reset = createRoute({
  method: "post",
  path: "/agents/session-agent/{sessionId}/reset",
  tags: tag,
  summary: "Clear the session: messages, files and usage",
  middleware,
  request: { params: SessionParams },
  responses: { 200: jsonOf(withMeta(OkSchema.shape)), ...refusals(404) },
});

const listFiles = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/files",
  tags: ["Files"],
  summary: "Files uploaded and not yet sent, or every file in the chat",
  middleware,
  request: {
    params: SessionParams,
    query: z.object({
      scope: z.enum(["pending", "chat"]).optional().openapi({
        description:
          "`pending` (the default): uploaded and not yet sent with a message. `chat`: every file the chat holds, newest first — sent uploads and files the agent made.",
      }),
    }),
  },
  responses: {
    200: jsonOf(withMeta({ attachments: z.array(AttachmentSchema) })),
    ...refusals(404),
  },
});

const upload = createRoute({
  method: "post",
  path: "/agents/session-agent/{sessionId}/files",
  tags: ["Files"],
  summary: "Upload a file for the next message",
  description:
    "The next message sent to the session carries every file uploaded since the last one.",
  middleware,
  request: {
    params: SessionParams,
    body: {
      required: true,
      content: {
        "multipart/form-data": {
          schema: z.object({
            file: z.any().openapi({ type: "string", format: "binary" }),
            thumbnail: z.any().optional().openapi({
              type: "string",
              format: "binary",
              description: "A PNG of a PDF's first page.",
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonOf(withMeta({ attachment: AttachmentSchema })),
    ...refusals(400, 404, 413),
  },
});

const download = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/files/{fileId}",
  tags: ["Files"],
  summary: "Download a file's bytes",
  middleware,
  request: { params: FileParams },
  responses: {
    200: {
      description: "The file.",
      content: {
        "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) },
      },
    },
    ...refusals(404),
  },
});

const thumbnail = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/files/{fileId}/thumb",
  tags: ["Files"],
  summary: "Download a PDF's first-page thumbnail",
  middleware,
  request: { params: FileParams },
  responses: {
    200: {
      description: "A PNG.",
      content: { "image/png": { schema: z.string().openapi({ format: "binary" }) } },
    },
    ...refusals(404),
  },
});

const removeFile = createRoute({
  method: "delete",
  path: "/agents/session-agent/{sessionId}/files/{fileId}",
  tags: ["Files"],
  summary: "Remove an uploaded file before it is sent",
  middleware,
  request: { params: FileParams },
  responses: { 200: jsonOf(withMeta(OkSchema.shape)), ...refusals(404) },
});

const listLists = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/lists",
  tags: ["Files"],
  summary: "The owner's lists, shared by every agent and session",
  description:
    "Every list the agent's owner keeps with the User lists capability, most recently changed first, with its entries. While the capability is off, `enabled` is false and no lists are returned.",
  middleware,
  request: { params: SessionParams },
  responses: {
    200: jsonOf(withMeta({ enabled: z.boolean(), lists: z.array(UserListSchema) })),
    ...refusals(404),
  },
});

const editSheet = createRoute({
  method: "post",
  path: "/agents/session-agent/{sessionId}/lists/{listId}/rows",
  tags: ["Files"],
  summary: "Edit a sheet's rows",
  description:
    "Remove, change and add rows on one of the owner's sheets in one go, all or none, checked like the agent's own writes: values are keyed by column name, computed columns cannot be set, and an update leaves the columns it does not name as they are. Answers with the sheet as it now is. A refused edit answers 400 with what was wrong; while User lists is off there is no such route.",
  middleware,
  request: {
    params: SessionParams.extend({
      listId: z.string().openapi({ param: { name: "listId", in: "path" } }),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              add: z.array(z.record(z.string(), z.unknown())).optional(),
              update: z
                .array(z.object({ id: z.number(), values: z.record(z.string(), z.unknown()) }))
                .optional(),
              remove: z.array(z.number()).optional(),
            })
            .openapi({ example: { update: [{ id: 3, values: { qty: 4 } }] } }),
        },
      },
    },
  },
  responses: { 200: jsonOf(withMeta({ list: UserListSchema })), ...refusals(400, 404) },
});

const columnTypes = z.enum(["text", "number", "date", "bool", "choice"]);

const editSheetStructure = createRoute({
  method: "post",
  path: "/agents/session-agent/{sessionId}/lists/{listId}/structure",
  tags: ["Files"],
  summary: "Change a sheet's columns, summaries and pivots",
  description:
    "Change one of the owner's sheets the way the agent's define_columns and set_summaries tools do: add, rename, retype, move, format or remove columns, set or clear a computed column's formula, set or remove summaries, and set or remove saved pivots. A rename carries into every formula and pivot that uses the old name. Column changes apply in order, all or none, then summary changes, then pivot changes, each all or none. Answers with the sheet as it now is; a refused change answers 400 with what was wrong.",
  middleware,
  request: {
    params: SessionParams.extend({
      listId: z.string().openapi({ param: { name: "listId", in: "path" } }),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              columns: z
                .array(
                  z.object({
                    op: z.enum([
                      "add",
                      "rename",
                      "retype",
                      "remove",
                      "move",
                      "format",
                      "set_formula",
                      "clear_formula",
                    ]),
                    column: z.string().optional(),
                    name: z.string().optional(),
                    to: z.string().optional(),
                    before: z.string().optional(),
                    type: columnTypes.optional(),
                    required: z.boolean().optional(),
                    options: z.array(z.string()).optional(),
                    formula: z.string().optional(),
                    format: NumberFormatSchema.nullable().optional(),
                  })
                )
                .optional(),
              summaries: z
                .object({
                  set: z.array(z.object({ name: z.string(), formula: z.string() })).optional(),
                  remove: z.array(z.string()).optional(),
                })
                .optional(),
              pivots: z
                .object({
                  set: z.array(SheetPivotSchema).optional(),
                  remove: z.array(z.string()).optional(),
                })
                .optional(),
            })
            .openapi({
              example: {
                columns: [
                  { op: "format", column: "price", format: { style: "currency", currency: "INR" } },
                ],
              },
            }),
        },
      },
    },
  },
  responses: { 200: jsonOf(withMeta({ list: UserListSchema })), ...refusals(400, 404) },
});

const listTasks = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/tasks",
  tags: ["Tasks"],
  summary: "Scheduled tasks the agent set itself",
  middleware,
  request: { params: SessionParams },
  responses: { 200: jsonOf(withMeta({ tasks: z.array(TaskSchema) })), ...refusals(404) },
});

const cancelTask = createRoute({
  method: "delete",
  path: "/agents/session-agent/{sessionId}/tasks/{taskId}",
  tags: ["Tasks"],
  summary: "Cancel a scheduled task",
  middleware,
  request: {
    params: SessionParams.extend({
      taskId: z.string().openapi({ param: { name: "taskId", in: "path" } }),
    }),
  },
  responses: { 200: jsonOf(withMeta(OkSchema.shape)), ...refusals(404) },
});

const live = createRoute({
  method: "get",
  path: "/agents/session-agent/{sessionId}/live",
  tags: tag,
  summary: "Attach to a reply still being written",
  description: `${EVENTS} 204 when nothing is in flight.`,
  middleware,
  request: {
    params: SessionParams,
    query: z.object({
      has: z
        .string()
        .optional()
        .openapi({ description: "The id of the last reply the caller already holds." }),
    }),
  },
  responses: {
    200: sse("The reply in flight."),
    204: { description: "Nothing in flight." },
    ...refusals(404),
  },
});

export function sessionAgentRoutes(app: ApiApp) {
  for (const route of [
    chat,
    stream,
    live,
    messages,
    summary,
    reset,
    listFiles,
    upload,
    download,
    thumbnail,
    removeFile,
    listLists,
    editSheet,
    editSheetStructure,
    listTasks,
    cancelTask,
  ]) {
    app.openapi(route, forward);
  }
}
