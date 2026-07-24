#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * expertapp-receptionist-mcp
 *
 * Lets an AI agent act as the receptionist for a business on expert.com.jm —
 * without the API key ever entering the model's own context. The key lives
 * only in this process's environment (set once in the MCP client's own
 * config), which is the whole point: the model calls typed tools like
 * create_booking(...) and never constructs an Authorization header, never
 * sees the key, and has nothing to leak into a transcript, log, or
 * prompt-injection-triggered echo.
 *
 * Configure by setting EXPERTAPP_API_KEY (required) and EXPERTAPP_BASE_URL
 * (optional, defaults to https://expert.com.jm) in the *server's* env block
 * in your MCP client config — never as something typed into a conversation.
 */

const API_KEY = process.env.EXPERTAPP_API_KEY;
// The apex domain (expert.com.jm) 308-redirects to www — and `fetch` strips
// the Authorization header on that cross-origin hop per spec, so a request
// against the apex domain silently ends up unauthenticated. www is the
// canonical, non-redirecting host; always default to it.
const BASE_URL = process.env.EXPERTAPP_BASE_URL ?? "https://www.expert.com.jm";

if (!API_KEY) {
  console.error(
    "[expertapp-receptionist-mcp] EXPERTAPP_API_KEY is not set. " +
      "Add it to this server's env block in your MCP client config (e.g. .mcp.json) — " +
      "generate one from Team > Reception & management access in the expert.com.jm dashboard."
  );
  process.exit(1);
}

type ApiResult = { status: number; body: unknown };

async function callApi(method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResult> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

/** Every tool returns the API's own JSON verbatim as text — the model reasons
 *  over the same shapes documented in the expertapp-receptionist skill, it
 *  just never sees how the request got authenticated. */
function toolResult(result: ApiResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result.body, null, 2) }],
    isError: result.status >= 400,
  };
}

const server = new McpServer({
  name: "expertapp-receptionist",
  version: "1.0.0",
});

server.tool(
  "list_services",
  "Every bookable service across the whole team, labelled with who it belongs to (staffMemberName is null for the owner's own services). Call this before offering anything to book.",
  {},
  async () => toolResult(await callApi("GET", "/api/agent/services"))
);

server.tool(
  "check_availability",
  "Open start times over the next two weeks for one service. Always call this and use a startsAt it actually returned — never guess or invent a time.",
  { serviceId: z.string().describe("A service id from list_services") },
  async ({ serviceId }) =>
    toolResult(await callApi("GET", `/api/agent/availability?serviceId=${encodeURIComponent(serviceId)}`))
);

server.tool(
  "create_booking",
  "Books an appointment. If collectPayment is true (default), the client is emailed a payment link and the booking is created right away — payment is the confirmation gate. If collectPayment is false, nothing is booked yet: the slot is held briefly and the client is emailed a link to confirm it themselves — tell the user a confirmation email is on its way, not that the appointment is booked, until you've separately verified it (e.g. via list_bookings).",
  {
    serviceId: z.string().describe("A service id from list_services"),
    startsAtIso: z.string().describe("A UTC instant returned by check_availability, e.g. 2026-08-01T14:00:00.000Z"),
    clientName: z.string(),
    clientEmail: z.string(),
    clientPhone: z.string().optional(),
    collectPayment: z.boolean().optional().describe("Defaults to true. Set false only for a genuinely no-charge appointment."),
  },
  async (params) => toolResult(await callApi("POST", "/api/agent/bookings", params))
);

server.tool(
  "list_bookings",
  "Every booking across the team, most recent first. Use this to find a booking to reschedule/cancel, or to answer 'what's on the calendar', or to confirm whether a held free booking actually got confirmed.",
  {},
  async () => toolResult(await callApi("GET", "/api/agent/bookings"))
);

server.tool(
  "reschedule_booking",
  "Moves a booking to a new time. Requires clientEmail and/or clientPhone matching the record on the booking (rejected if it doesn't match) — always ask the client to confirm this themselves before rescheduling on their behalf; don't guess or reuse it from earlier in the conversation.",
  {
    bookingId: z.string(),
    startsAtIso: z.string().describe("A UTC instant returned by check_availability"),
    clientEmail: z.string().optional(),
    clientPhone: z.string().optional(),
  },
  async ({ bookingId, ...body }) => toolResult(await callApi("POST", `/api/agent/bookings/${encodeURIComponent(bookingId)}/reschedule`, body))
);

server.tool(
  "request_cancellation",
  "Requests a cancellation. Does NOT cancel immediately: the client is emailed a confirm link and the booking stays fully active until they click it. May also be rejected outright if it's within the business's own cancellation-notice window — relay the stated notice period plainly if so, don't retry.",
  {
    bookingId: z.string(),
    reason: z.string().optional(),
  },
  async ({ bookingId, ...body }) => toolResult(await callApi("POST", `/api/agent/bookings/${encodeURIComponent(bookingId)}/cancel`, body))
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[expertapp-receptionist-mcp] Ready.");
