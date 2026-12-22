// Top-level tabbed wrapper switching between Antigravity (Gemini) and OpenAI Codex pools.
import { h, useState } from '../react.ts'
import { Button } from '../ui/Button.ts'
import { CodexSection } from './CodexSection.ts'
import type { SettingsSectionProps } from './SettingsSection.ts'

export function createTabbedConsole(
  AgySettingsSection: (props?: SettingsSectionProps) => unknown,
): (props?: SettingsSectionProps) => unknown {
  return function TabbedConsole(props?: SettingsSectionProps): unknown {
    const [tab, setTab] = useState<'agy' | 'codex'>('agy')
    return h('div', null,
      h('div', {
        style: {
          display: 'flex',
          gap: '6px',
          padding: '0 2px 10px 2px',
          borderBottom: '1px solid var(--agy-border-color, rgba(148,163,184,0.2))',
          marginBottom: '10px',
        },
      },
        h(Button, {
          variant: tab === 'agy' ? 'primary' : 'default',
          style: { fontSize: '12px', padding: '5px 12px', fontWeight: 600 },
          onClick: () => setTab('agy'),
        }, 'Antigravity (Gemini)'),
        h(Button, {
          variant: tab === 'codex' ? 'primary' : 'default',
          style: { fontSize: '12px', padding: '5px 12px', fontWeight: 600 },
          onClick: () => setTab('codex'),
        }, 'OpenAI Codex (ChatGPT)'),
      ),
      tab === 'agy' ? h(AgySettingsSection as never, (props ?? {}) as Record<string, unknown>) : h(CodexSection, null),
    )
  }
}
