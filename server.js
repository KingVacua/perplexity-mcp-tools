import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT) || 3000;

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
    tools: ["roll_dice"],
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
