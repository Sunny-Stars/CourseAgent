import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { requestSchema, WheelStore } from "./packages.ts";

const [python, store, source, until] = process.argv.slice(2);
const packages = new WheelStore({ python, store, source, toolDeadline:until ? Number(until) : undefined });
const server = new Server({ name: "course-runtime", version: "1.0.0" }, { capabilities: { tools: {} } });
const { $schema, ...schema } = z.toJSONSchema(requestSchema, { target: "draft-7" });
const name = "prepare_python_packages";
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name,
    description: "Prepare Python wheels from " + (source === "pypi" ? "public PyPI" : "the offline wheel directory") +
      ". Batch up to 8 package names or name==version pins. Run the returned install command with exec_command from the workspace. Never send secrets.",
    inputSchema: { ...schema, type: "object" as const },
    annotations: { destructiveHint: false, openWorldHint: source === "pypi", idempotentHint: true },
  }],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const start = performance.now();
  const result = params.name === name ? await packages.prepare(params.arguments) :
    { ok: false, error: "unknown_tool" };
  const text = JSON.stringify({ ...result, elapsed_ms: Math.round(performance.now() - start) });
  return { isError: !result.ok, content: [{ type: "text" as const, text }] };
});
await server.connect(new StdioServerTransport());
