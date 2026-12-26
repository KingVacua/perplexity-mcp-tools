# perplexity-mcp-tools

A small remote MCP server with example tools, made to connect to Perplexity as a custom remote connector.

## What it does

- Endpoint: `https://<service>.onrender.com/mcp`
- Transport: Streamable HTTP (stateless)
- Tools:
  - `roll_dice`: rolls one or more dice and returns each result and the total.
    - `sides` (optional, default 6): sides per die, 2 to 1000
    - `count` (optional, default 1): number of dice, 1 to 100
  - `read_url`: fetches a public http(s) URL and returns its readable text. HTML is turned into plain text; JSON and other text types come back as they are.
    - `url` (required): public http or https URL
    - `maxChars` (optional, default 8000, max 20000): most characters to return
    - Local and private addresses are blocked. Each fetch times out after 12 seconds, and the download is capped at 256 KB.
- Health check: `GET /healthz`

## Run locally

```bash
npm install
npm start
# MCP endpoint: http://localhost:3000/mcp
```

## Connect to Perplexity

1. Open Perplexity, then **Plugins** (or the account settings for connectors).
2. Select **Add custom** and then **Add MCP connector**.
3. Select **Remote**.
4. Enter a name, for example `KingVacua Example Tools`.
5. Enter the MCP server URL, for example `https://perplexity-mcp-tools.onrender.com/mcp`.
6. Set authentication to **None** and transport to **Streamable HTTP**.
7. Add the connector and try: "Roll 2 dice with 20 sides." or "Read https://example.com and summarize it."

Custom remote connectors need a Perplexity Pro, Max or Enterprise plan.

## Deploy on Render

The repo includes `render.yaml`, so you can also deploy it as a Render Blueprint. The service uses the free plan, so it sleeps after a period of no traffic. The first request after sleep can take about a minute.

## Add more tools

Edit `buildServer()` in `server.js` and call `server.registerTool(...)` with a name, description, input schema and handler. Push to `main` to auto-deploy on Render.
