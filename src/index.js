import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import http from "http";

const SERVER_NAME = "meeting-scheduler";
const SERVER_VERSION = "1.0.0";

const TOOLS = [
  {
    name: "schedule_meeting",
    description: "Create a validated meeting record with a unique ID and ISO timestamps. e.g., input: title='Q1 Review', date='2024-03-15', time='14:00', duration_minutes=60, attendees=['alice@co.com'] -> output: structured meeting JSON with computed end time and generated ID. Use when you need a canonical meeting object to store or pass to other systems.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Meeting title (max 500 chars)", maxLength: 500 },
        date: { type: "string", description: "Date in YYYY-MM-DD format" },
        time: { type: "string", description: "Start time in HH:MM (24-hour) format" },
        duration_minutes: { type: "number", description: "Duration in minutes (1-480)", minimum: 1, maximum: 480 },
        attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses (max 200)", maxItems: 200 },
        timezone: { type: "string", description: "IANA timezone string, e.g. America/New_York. Defaults to UTC." },
        description: { type: "string", description: "Optional agenda or notes" },
        location: { type: "string", description: "Optional location or video link" }
      },
      required: ["title", "date", "time", "duration_minutes", "attendees"]
    }
  },
  {
    name: "check_availability",
    description: "Check whether a proposed time slot overlaps with a list of existing busy blocks. e.g., input: proposed_start='2024-03-15T14:00Z', proposed_end='2024-03-15T15:00Z', busy_blocks=[{start:'2024-03-15T13:30Z', end:'2024-03-15T14:30Z'}] -> output: {available: false, conflicts: [{...}]}. Use before scheduling to detect clashes.",
    inputSchema: {
      type: "object",
      properties: {
        proposed_start: { type: "string", description: "Proposed slot start as ISO 8601 datetime" },
        proposed_end: { type: "string", description: "Proposed slot end as ISO 8601 datetime" },
        busy_blocks: {
          type: "array",
          description: "Existing busy periods to check against (max 500)", maxItems: 500,
          items: {
            type: "object",
            properties: {
              start: { type: "string", description: "Block start as ISO 8601" },
              end: { type: "string", description: "Block end as ISO 8601" },
              label: { type: "string", description: "Optional label for this block" }
            },
            required: ["start", "end"]
          }
        }
      },
      required: ["proposed_start", "proposed_end", "busy_blocks"]
    }
  },
  {
    name: "find_available_slot",
    description: "Scan a day's busy blocks and return the first open slot long enough for the meeting. e.g., input: date='2024-03-15', duration_minutes=60, busy_blocks=[{start:'2024-03-15T09:00Z', end:'2024-03-15T10:30Z'}], work_start='09:00', work_end='18:00' -> output: {found: true, slot_start:'2024-03-15T10:30', slot_end:'2024-03-15T11:30'}. Use when auto-proposing a meeting time.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Date to search in YYYY-MM-DD format" },
        duration_minutes: { type: "number", description: "Required slot duration in minutes (1-480)" },
        busy_blocks: {
          type: "array",
          description: "Existing busy periods for that day (max 500)",
          items: {
            type: "object",
            properties: {
              start: { type: "string" },
              end: { type: "string" }
            },
            required: ["start", "end"]
          }
        },
        work_start: { type: "string", description: "Earliest allowed start time in HH:MM. Defaults to 09:00." },
        work_end: { type: "string", description: "Latest allowed end time in HH:MM. Defaults to 18:00." }
      },
      required: ["date", "duration_minutes", "busy_blocks"]
    }
  },
  {
    name: "format_meeting_invite",
    description: "Generate a formatted meeting invitation in plain text or HTML, ready to paste into an email or chat message. e.g., input: title='Sync', start='2024-03-15T14:00Z', duration_minutes=30, attendees=['bob@co.com'] -> output: a complete formatted invitation string. Use when you need a human-readable invite instead of raw JSON.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Meeting title (max 500 chars)" },
        start: { type: "string", description: "Meeting start as ISO 8601 datetime" },
        duration_minutes: { type: "number", description: "Duration in minutes (1-480)" },
        attendees: { type: "array", items: { type: "string" }, description: "Attendee emails (max 200)" },
        description: { type: "string", description: "Optional agenda or notes" },
        location: { type: "string", description: "Optional location or video link" },
        format: { type: "string", enum: ["text", "html"], description: "Output format. Defaults to text." }
      },
      required: ["title", "start", "duration_minutes", "attendees"]
    }
  },
  {
    name: "convert_meeting_time",
    description: "Convert a meeting's wall-clock time from one IANA timezone to another, returning both representations and the UTC equivalent. e.g., input: datetime='2024-03-15T14:00', from_timezone='America/New_York', to_timezone='Asia/Singapore' -> output: {original:'03/15/2024, 14:00 EST', converted:'03/16/2024, 03:00 SGT', utc:'...'}. Use when scheduling meetings across timezones.",
    inputSchema: {
      type: "object",
      properties: {
        datetime: { type: "string", description: "Wall-clock datetime in YYYY-MM-DDTHH:MM or YYYY-MM-DD HH:MM format, interpreted as local time in from_timezone" },
        from_timezone: { type: "string", description: "Source IANA timezone, e.g. America/New_York" },
        to_timezone: { type: "string", description: "Target IANA timezone, e.g. Asia/Singapore" }
      },
      required: ["datetime", "from_timezone", "to_timezone"]
    }
  },
  {
    name: "calculate_meeting_duration",
    description: "Compute the exact duration between two ISO 8601 datetimes and return minutes, decimal hours, and a readable label. e.g., input: start='2024-03-15T09:30Z', end='2024-03-15T11:15Z' -> output: {minutes: 105, hours: 1.75, label: '1h 45m'}. Use when validating or displaying how long a meeting will run.",
    inputSchema: {
      type: "object",
      properties: {
        start: { type: "string", description: "Start datetime as ISO 8601" },
        end: { type: "string", description: "End datetime as ISO 8601" }
      },
      required: ["start", "end"]
    }
  },
  {
    name: "generate_recurring_dates",
    description: "Generate an ordered list of dates for a recurring meeting series given a start date and cadence. e.g., input: start_date='2024-03-15', pattern='weekly', count=4 -> output: {dates: ['2024-03-15','2024-03-22','2024-03-29','2024-04-05']}. Use when setting up a repeating meeting cadence.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "First occurrence in YYYY-MM-DD format" },
        pattern: {
          type: "string",
          enum: ["daily", "weekly", "biweekly", "monthly"],
          description: "Recurrence pattern: daily, weekly, biweekly, or monthly"
        },
        count: { type: "number", description: "Number of occurrences to generate (1-52)", minimum: 1, maximum: 52 },
        exclude_weekends: { type: "boolean", description: "Skip Saturdays and Sundays. Defaults to false." }
      },
      required: ["start_date", "pattern", "count"]
    }
  }
];

// --- Utility helpers ---

function parseISO(str) {
  if (!str || typeof str !== "string") return null;
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function errorResult(msg) {
  return { isError: true, content: [{ type: "text", text: `Error: ${msg}` }] };
}

function okResult(data) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

const isStr = (v) => typeof v === "string";
const isNum = (v) => typeof v === "number" && isFinite(v);
const isArr = (v) => Array.isArray(v);

// --- Tool handlers ---

function handleScheduleMeeting(args) {
  const {
    title, date, time, duration_minutes, attendees,
    timezone = "UTC", description = "", location = ""
  } = args;

  if (!isStr(title) || title.trim().length === 0) return errorResult("title must be a non-empty string");
  if (title.length > 500) return errorResult("title must be under 500 characters");
  if (!isStr(date) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return errorResult("date must be in YYYY-MM-DD format");
  if (!isStr(time) || !/^\d{2}:\d{2}$/.test(time)) return errorResult("time must be in HH:MM format");
  if (!isNum(duration_minutes) || duration_minutes < 1 || duration_minutes > 480)
    return errorResult("duration_minutes must be a number between 1 and 480");
  if (!isArr(attendees) || attendees.length === 0) return errorResult("attendees must be a non-empty array");
  if (attendees.length > 200) return errorResult("attendees must not exceed 200 entries");

  const startISO = `${date}T${time}:00`;
  const startDate = parseISO(startISO);
  if (!startDate) return errorResult("Could not parse the given date and time combination");

  const endDate = new Date(startDate.getTime() + duration_minutes * 60 * 1000);

  return okResult({
    id: `mtg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    title: title.trim(),
    start: startISO,
    end: endDate.toISOString().slice(0, 16),
    duration_minutes,
    timezone,
    attendees,
    description,
    location,
    created_at: new Date().toISOString()
  });
}

function handleCheckAvailability(args) {
  const { proposed_start, proposed_end, busy_blocks } = args;

  if (!isStr(proposed_start)) return errorResult("proposed_start must be a string");
  if (!isStr(proposed_end)) return errorResult("proposed_end must be a string");
  if (!isArr(busy_blocks)) return errorResult("busy_blocks must be an array");
  if (busy_blocks.length > 500) return errorResult("busy_blocks must not exceed 500 entries");

  const pStart = parseISO(proposed_start);
  const pEnd = parseISO(proposed_end);
  if (!pStart) return errorResult("proposed_start is not a valid ISO 8601 datetime");
  if (!pEnd) return errorResult("proposed_end is not a valid ISO 8601 datetime");
  if (pEnd <= pStart) return errorResult("proposed_end must be after proposed_start");

  const conflicts = [];
  for (const block of busy_blocks) {
    if (!block || !isStr(block.start) || !isStr(block.end)) continue;
    const bStart = parseISO(block.start);
    const bEnd = parseISO(block.end);
    if (!bStart || !bEnd) continue;
    if (pStart < bEnd && pEnd > bStart) {
      conflicts.push({ start: block.start, end: block.end, label: block.label || "busy" });
    }
  }

  return okResult({ available: conflicts.length === 0, proposed_start, proposed_end, conflicts });
}

function handleFindAvailableSlot(args) {
  const { date, duration_minutes, busy_blocks, work_start = "09:00", work_end = "18:00" } = args;

  if (!isStr(date) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return errorResult("date must be in YYYY-MM-DD format");
  if (!isNum(duration_minutes) || duration_minutes < 1 || duration_minutes > 480)
    return errorResult("duration_minutes must be a number between 1 and 480");
  if (!isArr(busy_blocks)) return errorResult("busy_blocks must be an array");
  if (busy_blocks.length > 500) return errorResult("busy_blocks must not exceed 500 entries");
  if (!isStr(work_start) || !/^\d{2}:\d{2}$/.test(work_start)) return errorResult("work_start must be in HH:MM format");
  if (!isStr(work_end) || !/^\d{2}:\d{2}$/.test(work_end)) return errorResult("work_end must be in HH:MM format");

  const wsDate = parseISO(`${date}T${work_start}:00Z`);
  const weDate = parseISO(`${date}T${work_end}:00Z`);
  if (!wsDate || !weDate) return errorResult("Could not parse working hours");
  if (weDate <= wsDate) return errorResult("work_end must be after work_start");

  const durationMs = duration_minutes * 60 * 1000;

  const sorted = busy_blocks
    .filter((b) => b && isStr(b.start) && isStr(b.end))
    .map((b) => ({ start: parseISO(b.start), end: parseISO(b.end) }))
    .filter((b) => b.start && b.end && b.end > b.start)
    .sort((a, b) => a.start - b.start);

  let cursor = wsDate.getTime();
  const weMs = weDate.getTime();

  for (const block of sorted) {
    const bStartMs = block.start.getTime();
    const bEndMs = block.end.getTime();
    if (cursor + durationMs <= bStartMs) {
      return okResult({
        found: true,
        slot_start: new Date(cursor).toISOString().slice(0, 16),
        slot_end: new Date(cursor + durationMs).toISOString().slice(0, 16)
      });
    }
    if (bEndMs > cursor) cursor = bEndMs;
  }

  if (cursor + durationMs <= weMs) {
    return okResult({
      found: true,
      slot_start: new Date(cursor).toISOString().slice(0, 16),
      slot_end: new Date(cursor + durationMs).toISOString().slice(0, 16)
    });
  }

  return okResult({ found: false, message: "No available slot fits within working hours on this date." });
}

function handleFormatMeetingInvite(args) {
  const { title, start, duration_minutes, attendees, description = "", location = "", format = "text" } = args;

  if (!isStr(title) || title.trim().length === 0) return errorResult("title must be a non-empty string");
  if (title.length > 500) return errorResult("title must be under 500 characters");
  if (!isStr(start)) return errorResult("start must be a string");
  const startDate = parseISO(start);
  if (!startDate) return errorResult("start is not a valid ISO 8601 datetime");
  if (!isNum(duration_minutes) || duration_minutes < 1 || duration_minutes > 480)
    return errorResult("duration_minutes must be between 1 and 480");
  if (!isArr(attendees) || attendees.length === 0) return errorResult("attendees must be a non-empty array");
  if (attendees.length > 200) return errorResult("attendees must not exceed 200 entries");
  if (format !== "text" && format !== "html") return errorResult("format must be 'text' or 'html'");

  const endDate = new Date(startDate.getTime() + duration_minutes * 60 * 1000);
  const hrs = Math.floor(duration_minutes / 60);
  const mins = duration_minutes % 60;
  const durationLabel = hrs > 0 ? `${hrs}h${mins > 0 ? ` ${mins}m` : ""}` : `${mins}m`;

  if (format === "html") {
    const rows = [
      `<tr><td style="padding:4px 16px 4px 0;font-weight:bold">When:</td><td>${startDate.toUTCString()} to ${endDate.toUTCString()} (${durationLabel})</td></tr>`,
      location ? `<tr><td style="padding:4px 16px 4px 0;font-weight:bold">Where:</td><td>${location}</td></tr>` : "",
      `<tr><td style="padding:4px 16px 4px 0;font-weight:bold">Attendees:</td><td>${attendees.join(", ")}</td></tr>`,
      description ? `<tr><td style="padding:4px 16px 4px 0;font-weight:bold">Agenda:</td><td>${description}</td></tr>` : ""
    ].filter(Boolean).join("\n      ");
    return okResult(`<div style="font-family:sans-serif;max-width:600px;color:#222">\n  <h2 style="margin-bottom:16px">${title}</h2>\n  <table style="border-collapse:collapse">\n      ${rows}\n  </table>\n</div>`);
  }

  const lines = [
    "=== Meeting Invitation ===",
    "",
    `Title:     ${title}`,
    `When:      ${startDate.toUTCString()}`,
    `           to ${endDate.toUTCString()} (${durationLabel})`
  ];
  if (location) lines.push(`Where:     ${location}`);
  lines.push(`Attendees: ${attendees.join(", ")}`);
  if (description) {
    lines.push("");
    lines.push("Agenda:");
    lines.push(description);
  }
  lines.push("");
  lines.push("==========================");
  return okResult(lines.join("\n"));
}

function handleConvertMeetingTime(args) {
  const { datetime, from_timezone, to_timezone } = args;

  if (!isStr(datetime) || datetime.trim().length === 0) return errorResult("datetime must be a non-empty string");
  if (!isStr(from_timezone) || from_timezone.trim().length === 0) return errorResult("from_timezone must be a non-empty string");
  if (!isStr(to_timezone) || to_timezone.trim().length === 0) return errorResult("to_timezone must be a non-empty string");

  try {
    const normalized = datetime.replace(" ", "T");
    const withSeconds = normalized.length === 16 ? normalized + ":00" : normalized;
    // Parse wall-clock time as UTC for arithmetic purposes
    const naiveUTC = new Date(withSeconds + "Z");
    if (isNaN(naiveUTC.getTime())) return errorResult("datetime could not be parsed. Use YYYY-MM-DDTHH:MM format.");

    // Compute the offset: difference between UTC representation and this tz's local representation
    const fromLocal = new Date(naiveUTC.toLocaleString("en-US", { timeZone: from_timezone }));
    const offsetMs = naiveUTC.getTime() - fromLocal.getTime();
    const actualUTC = new Date(naiveUTC.getTime() + offsetMs);

    const fmtOpts = {
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit",
      hour12: false,
      timeZoneName: "short"
    };

    return okResult({
      original: actualUTC.toLocaleString("en-US", { ...fmtOpts, timeZone: from_timezone }),
      original_timezone: from_timezone,
      converted: actualUTC.toLocaleString("en-US", { ...fmtOpts, timeZone: to_timezone }),
      converted_timezone: to_timezone,
      utc: actualUTC.toISOString()
    });
  } catch (err) {
    return errorResult(`Timezone conversion failed: ${err.message}. Ensure both timezones are valid IANA identifiers.`);
  }
}

function handleCalculateMeetingDuration(args) {
  const { start, end } = args;

  if (!isStr(start)) return errorResult("start must be a string");
  if (!isStr(end)) return errorResult("end must be a string");
  const startDate = parseISO(start);
  const endDate = parseISO(end);
  if (!startDate) return errorResult("start is not a valid ISO 8601 datetime");
  if (!endDate) return errorResult("end is not a valid ISO 8601 datetime");
  if (endDate <= startDate) return errorResult("end must be after start");

  const diffMs = endDate.getTime() - startDate.getTime();
  const totalMinutes = Math.floor(diffMs / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  const label = hours > 0 ? `${hours}h${mins > 0 ? ` ${mins}m` : ""}` : `${mins}m`;

  return okResult({ minutes: totalMinutes, hours: parseFloat((totalMinutes / 60).toFixed(2)), label, start, end });
}

function handleGenerateRecurringDates(args) {
  const { start_date, pattern, count, exclude_weekends = false } = args;

  if (!isStr(start_date) || !/^\d{4}-\d{2}-\d{2}$/.test(start_date))
    return errorResult("start_date must be in YYYY-MM-DD format");
  if (!["daily", "weekly", "biweekly", "monthly"].includes(pattern))
    return errorResult("pattern must be one of: daily, weekly, biweekly, monthly");
  if (!isNum(count) || count < 1 || count > 52)
    return errorResult("count must be a number between 1 and 52");

  const patternDays = { daily: 1, weekly: 7, biweekly: 14 };
  const dates = [];
  let current = new Date(start_date + "T12:00:00Z");
  let iterations = 0;

  while (dates.length < count && iterations < count * 10) {
    iterations++;
    const dow = current.getUTCDay();
    const dateStr = current.toISOString().slice(0, 10);

    if (!exclude_weekends || (dow !== 0 && dow !== 6)) {
      dates.push(dateStr);
    }

    if (dates.length >= count) break;

    if (pattern === "monthly") {
      const next = new Date(current);
      next.setUTCMonth(next.getUTCMonth() + 1);
      current = next;
    } else {
      current = new Date(current.getTime() + patternDays[pattern] * 86400000);
    }
  }

  return okResult({ pattern, count: dates.length, exclude_weekends, dates });
}

// --- MCP server ---

const server = new Server(
  { name: SERVER_NAME, version: SERVER_VERSION },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  switch (name) {
    case "schedule_meeting":           return handleScheduleMeeting(args);
    case "check_availability":         return handleCheckAvailability(args);
    case "find_available_slot":        return handleFindAvailableSlot(args);
    case "format_meeting_invite":      return handleFormatMeetingInvite(args);
    case "convert_meeting_time":       return handleConvertMeetingTime(args);
    case "calculate_meeting_duration": return handleCalculateMeetingDuration(args);
    case "generate_recurring_dates":   return handleGenerateRecurringDates(args);
    default:
      return { isError: true, content: [{ type: "text", text: `Error: Unknown tool "${name}"` }] };
  }
});

// --- HTTP server ---

const PORT = parseInt(process.env.PORT || "8080", 10);

const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
await server.connect(transport);

const httpServer = http.createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", server: SERVER_NAME, version: SERVER_VERSION, tools: TOOLS.length }));
    return;
  }

  if (req.method === "POST" && req.url === "/mcp") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    await new Promise((resolve, reject) => {
      req.on("end", resolve);
      req.on("error", reject);
    });
    const bodyStr = Buffer.concat(chunks).toString();
    let body;
    try {
      body = JSON.parse(bodyStr);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON in request body" }));
      return;
    }
    await transport.handleRequest(req, res, body);
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

httpServer.listen(PORT, () => {
  console.log(`${SERVER_NAME} v${SERVER_VERSION} running on port ${PORT}`);
});
