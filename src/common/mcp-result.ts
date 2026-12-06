/** Standard MCP CallToolResult content produced by the reverse bridge. */
export type McpTextContent = { type: 'text'; text: string }
export type McpImageContent = { type: 'image'; mimeType: string; data: string }
export interface McpToolResult {
  content: Array<McpTextContent | McpImageContent>
  isError?: boolean
}
