// Top-level tabbed wrapper switching between Antigravity (Gemini) and OpenAI Codex pools.
import { h, useEffect, useState } from '../react.ts'
import { Button } from '../ui/Button.ts'
import { agyModalStore, type ConsoleTab } from '../ui/Modal.ts'
import { CodexSection } from './CodexSection.ts'
import type { SettingsSectionProps } from './SettingsSection.ts'

export function createTabbedConsole(
  AgySettingsSection: (props?: SettingsSectionProps) => unknown,
): (props?: SettingsSectionProps) => unknown {
  return function TabbedConsole(props?: SettingsSectionProps): unknown {
    const isModal = props?.isModal === true
    const [tab, setTab] = useState<ConsoleTab>(() => (isModal ? agyModalStore.activeTab : 'agy'))

    useEffect(() => {
      if (!isModal) return
      setTab(agyModalStore.activeTab)
      return agyModalStore.subscribe(() => setTab(agyModalStore.activeTab))
    }, [isModal])

    const selectTab = (next: ConsoleTab): void => {
      setTab(next)
      if (isModal) agyModalStore.setTab(next)
    }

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
          onClick: () => selectTab('agy'),
        }, 'Antigravity (Google / Claude)'),
        h(Button, {
          variant: tab === 'codex' ? 'primary' : 'default',
          style: { fontSize: '12px', padding: '5px 12px', fontWeight: 600 },
          onClick: () => selectTab('codex'),
        }, 'OpenAI Codex (ChatGPT)'),
      ),
      tab === 'agy' ? h(AgySettingsSection as never, (props ?? {}) as Record<string, unknown>) : h(CodexSection, null),
    )
  }
}
