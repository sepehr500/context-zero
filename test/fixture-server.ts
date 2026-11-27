// Minimal stdio MCP server exercising the shapes coz must handle.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { deflateSync } from "node:zlib";
import { z } from "zod";

/** Solid-color RGB PNG, built by hand so the fixture has no image dependency. */
const png = (w: number, h: number, rgb: [number, number, number]): string => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
};

const server = new McpServer({ name: "fixture", version: "1.0.0" }, { instructions: "Fixture server for coz tests. Tools: echo, add, list_items, fail, image, slow." });

server.registerTool(
  "echo",
  { description: "Echo the given text back. Useful for testing.", inputSchema: { text: z.string().describe("Text to echo") }, annotations: { readOnlyHint: true } },
  async ({ text }) => ({ content: [{ type: "text", text }] }),
);

server.registerTool(
  "add",
  {
    description: "Add two numbers and return the sum as structured content.",
    inputSchema: { a: z.number(), b: z.number() },
    outputSchema: { sum: z.number() },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }], structuredContent: { sum: a + b } }),
);

server.registerTool(
  "list_items",
  {
    description: "List inventory items with cursor pagination. Returns pretty-printed JSON text.",
    inputSchema: { limit: z.number().optional().describe("Page size"), cursor: z.string().optional(), tags: z.array(z.string()).optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ limit = 3, cursor, tags }) => {
    const start = cursor ? Number(cursor) : 0;
    const items = Array.from({ length: limit }, (_, i) => ({ id: start + i, name: `item-${start + i}`, tags: tags ?? [] }));
    return { content: [{ type: "text", text: JSON.stringify({ items, next: String(start + limit) }, null, 2) }] };
  },
);

server.registerTool(
  "find_items",
  {
    description: "Find inventory items; echoes the arguments it received as structured content.",
    inputSchema: {
      query: z.string(),
      orderBy: z.enum(["name", "createdAt"]).optional(),
      includeArchived: z.boolean().optional(),
      maxResults: z.number().optional(),
      tags: z.array(z.string()).optional(),
      filter: z.object({ state: z.string().optional(), ownerId: z.string().optional() }).optional(),
    },
    outputSchema: { received: z.record(z.string(), z.unknown()) },
    annotations: { readOnlyHint: true },
  },
  async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }], structuredContent: { received: args } }),
);

server.registerTool(
  "delete_item",
  { description: "Permanently delete an inventory item.", inputSchema: { id: z.number() }, annotations: { destructiveHint: true } },
  async ({ id }) => ({ content: [{ type: "text", text: `deleted ${id}` }] }),
);

server.registerTool(
  "fail",
  { description: "Always reports a tool error.", inputSchema: {} },
  async () => ({ isError: true, content: [{ type: "text", text: "boom: intentional failure" }] }),
);

server.registerTool(
  "image",
  { description: "Return a 32x32 solid-color PNG swatch.", inputSchema: {} },
  async () => ({ content: [{ type: "image", mimeType: "image/png", data: png(32, 32, [220, 20, 20]) }] }),
);

server.registerResource("readme", "fixture://readme", { mimeType: "text/plain", description: "Fixture readme" }, async (uri) => ({
  contents: [{ uri: uri.href, text: "fixture readme body" }],
}));

await server.connect(new StdioServerTransport());
