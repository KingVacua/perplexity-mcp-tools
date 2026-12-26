import express from "express";
import net from "node:net";
import { lookup } from "node:dns/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT) || 3000;

// Limits for the read_url tool.
const FETCH_TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_REDIRECTS = 5;

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  middot: "\u00b7",
  bull: "\u2022",
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const n =
        code[1].toLowerCase() === "x"
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff
        ? String.fromCodePoint(n)
        : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

// Return true for addresses that must not be fetched from the server.
function isPrivateIp(ip) {
  const clean = ip.toLowerCase().replace(/^\[|\]$/g, "");

  if (net.isIPv4(clean)) {
    const [a, b, c] = clean.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(clean)) {
    if (clean === "::" || clean === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(clean)) return true; // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(clean)) return true; // fe80::/10 link local
    if (/^ff[0-9a-f]{2}:/.test(clean)) return true; // multicast
    if (/^2001:db8:/.test(clean)) return true; // documentation
    const mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }

  // Unknown address format: block it.
  return true;
}

// Check that a URL is http(s) and points only to public addresses.
async function assertPublicUrl(url) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are allowed.");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("Local and private addresses are blocked.");
  }

  const ipVersion = net.isIP(host);
  let addresses;
  if (ipVersion) {
    addresses = [{ address: host }];
  } else {
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new Error(`Could not find the host "${host}".`);
    }
  }

  if (!addresses.length) {
    throw new Error(`Could not find the host "${host}".`);
  }
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new Error("Local and private addresses are blocked.");
    }
  }
}

// Fetch a URL, checking every redirect hop. Redirects are followed by hand.
async function fetchPublic(startUrl, signal) {
  let current = new URL(startUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(current);

    const response = await fetch(current, {
      redirect: "manual",
      signal,
      headers: {
        "user-agent":
          "KingVacua-MCP-ReadURL/1.0 (+https://github.com/KingVacua/perplexity-mcp-tools)",
        accept:
          "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
      },
    });

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      // Discard the redirect body before the next hop.
      await response.body?.cancel().catch(() => {});
      current = new URL(location, current);
      continue;
    }

    return { response, finalUrl: current };
  }

  throw new Error("Too many redirects.");
}

async function readBodyLimited(response) {
  if (!response.body) return { text: "", cut: false };

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = MAX_RESPONSE_BYTES - size;
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining));
      size += remaining;
      await reader.cancel().catch(() => {});
      return { text: Buffer.concat(chunks).toString("utf8"), cut: true };
    }
    chunks.push(value);
    size += value.byteLength;
  }

  return { text: Buffer.concat(chunks).toString("utf8"), cut: false };
}

function htmlToText(html) {
  let title = "";
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) title = decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim();

  let text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|ul|ol)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  text = decodeEntities(text)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text };
}

// Build one MCP server instance with all tools registered.
function buildServer() {
  const server = new McpServer({
    name: "kingvacua-example-tools",
    version: "1.0.0",
  });

  server.registerTool(
    "roll_dice",
    {
      title: "Roll dice",
      description:
        "Roll one or more dice and return each result and the total. Use this for random dice rolls, board games, or simple random numbers.",
      inputSchema: {
        sides: z
          .number()
          .int()
          .min(2)
          .max(1000)
          .default(6)
          .describe("Number of sides on each die. Default is 6."),
        count: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(1)
          .describe("How many dice to roll. Default is 1."),
      },
    },
    async ({ sides, count }) => {
      const rolls = [];
      for (let i = 0; i < count; i++) {
        rolls.push(Math.floor(Math.random() * sides) + 1);
      }
      const total = rolls.reduce((sum, n) => sum + n, 0);
      return {
        content: [
          {
            type: "text",
            text: `Rolled ${count}d${sides}: [${rolls.join(", ")}]. Total: ${total}.`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "read_url",
    {
      title: "Read a public web page",
      description:
        "Fetch a public http(s) URL and return its readable text. Use it to read a web page the user links, or to call a public API that needs no key. HTML pages are converted to plain text. Private and local addresses are blocked. Output is cut at maxChars.",
      inputSchema: {
        url: z
          .string()
          .url()
          .describe("Public http or https URL to read."),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(20000)
          .default(8000)
          .describe("Maximum characters of text to return. Default is 8000, max 20000."),
      },
    },
    async ({ url, maxChars }) => {
      try {
        const { response, finalUrl } = await fetchPublic(
          url,
          AbortSignal.timeout(FETCH_TIMEOUT_MS)
        );
        const { text: raw, cut } = await readBodyLimited(response);
        const contentType = response.headers.get("content-type") || "unknown";

        const fail = (message) => ({
          content: [{ type: "text", text: message }],
          isError: true,
        });

        if (response.status >= 400) {
          return fail(
            `The page returned HTTP ${response.status} ${response.statusText || ""}.`.trim()
          );
        }

        const lowerType = contentType.toLowerCase();
        const looksHtml =
          lowerType.includes("html") || /^\s*<(!doctype html|html)/i.test(raw);
        const isText =
          looksHtml ||
          lowerType.startsWith("text/") ||
          lowerType.includes("json") ||
          lowerType.includes("xml") ||
          lowerType.includes("javascript") ||
          contentType === "unknown";

        if (!isText) {
          return fail(
            `This URL returned ${contentType}, which is not text. This tool can only read text, HTML and JSON pages.`
          );
        }

        let title = "";
        let body = raw;
        if (looksHtml) {
          const parsed = htmlToText(raw);
          title = parsed.title;
          body = parsed.text;
        } else {
          body = body.trim();
        }

        if (!body) body = "(The page has no readable text.)";

        let output = body;
        let note = "";
        if (output.length > maxChars) {
          output = output.slice(0, maxChars);
          note = `\n\n[Cut at ${maxChars} characters. The page text is longer.]`;
        }

        const header = [
          `URL: ${finalUrl.href}`,
          `Status: ${response.status}`,
          `Content-Type: ${contentType}`,
          ...(title ? [`Title: ${title}`] : []),
          "",
        ].join("\n");

        return {
          content: [
            {
              type: "text",
              text: `${header}${output}${note}${cut ? "\n\n[The page was larger than the download limit and was cut short.]" : ""}`,
            },
          ],
        };
      } catch (error) {
        const message =
          error?.name === "TimeoutError" || error?.name === "AbortError"
            ? `The page did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds.`
            : error?.message || "Could not read the URL.";
        return {
          content: [{ type: "text", text: `Could not read the URL: ${message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

const app = express();
app.use(express.json());

// Health check for Render and uptime monitors.
app.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

// Simple info page.
app.get("/", (_req, res) => {
  res.json({
    name: "kingvacua-example-tools",
    mcp_endpoint: "/mcp",
    transport: "streamable-http",
    tools: ["roll_dice", "read_url"],
  });
});

// MCP endpoint: stateless Streamable HTTP. One server per request.
app.post("/mcp", async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request error:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Stateless server: no server-initiated stream and no sessions to delete.
const methodNotAllowed = (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`MCP server listening on port ${PORT} at /mcp`);
});
