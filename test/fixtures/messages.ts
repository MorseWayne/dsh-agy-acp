import { type GenerateOptions, createAssistantMessage, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'

export function fixtureUser(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

export function fixtureAssistant(text: string) {
  return createAssistantMessage({ source: { provider: 'antigravity-acp', model: 'gemini-4-neon' }, content: [{ type: 'text', text }] })
}

export function fixtureSession(id: string): NonNullable<GenerateOptions['sessionId']> {
  return id as NonNullable<GenerateOptions['sessionId']>
}

export function fixturePtcSdk(...names: string[]) {
  const members = names.map(name => `  ${name}: { value: string };`).join('\n')
  return createMessage({
    role: 'system',
    source: { kind: 'system-prompt', sections: [{ name: 'tools:sdk', state: 'active', order: 5000, contentIndex: 0 }] },
    content: [{ type: 'text', text: `interface ToolArgsMap {\n${members}\n}` }],
  })
}
