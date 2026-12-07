import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { WRAPPER_TOOL_NAME } from './types.ts'

export type McpToolView = () => readonly ToolSchema[]

/** Preserve the step's projected schemas. A host root may offer more tools or broader parameters. */
export function stepToolSchemas(tools: readonly ToolSchema[], bindings?: ReadonlySet<string>): readonly ToolSchema[] {
  if (!bindings) return tools
  return Array.from(bindings, name => ({
    name,
    description: `Use the arguments declared for ${name} in the host TypeScript ToolArgsMap.`,
    parameters: { type: 'object', additionalProperties: true },
  }))
}

export function scopedToolView(
  declared: readonly ToolSchema[],
  codeMode: boolean,
  available: (name: string) => boolean,
): McpToolView {
  return () => codeMode
    ? (available(WRAPPER_TOOL_NAME) ? declared : [])
    : declared.filter(tool => available(tool.name))
}
