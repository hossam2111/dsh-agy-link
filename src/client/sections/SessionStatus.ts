// Session header badge: shows the scheduled active account, opens the console
// modal, and (on exactly one mounted header) hosts the modal portal. The header
// is a READOUT, not a picker — it displays exactly the server-scheduled account.

import type { CodexPoolData } from '../../common/codex-types.ts';
import { modelFamilyOf, type FamilyQuotaInfo, type ModelFamily } from '../../common/pool-types.ts';
import { agyIcon } from '../icons.ts';
import { h, useEffect, useRef, useState } from '../react.ts';
import { isUiVisible, useAgyStatus } from '../status.ts';
import { Button } from '../ui/Button.ts';
import { agyModalStore, modalHostManager, Modal, portalToBody } from '../ui/Modal.ts';
import { useAgyTranslation, type LocaleLike } from '../hooks/useTranslation.ts';

export type SettingsSectionComponent = (props?: { isModal?: boolean; onClose?: () => void }) => unknown;

function renderCodexBadge(codexPool: CodexPoolData | undefined, onOpen: () => void): unknown {
	const accounts = codexPool?.accounts ?? [];
	if (accounts.length === 0) return null;
	const activeId = codexPool?.activeAccountId ?? codexPool?.lastActiveAccountId ?? accounts[0]?.id;
	const activeAcc = accounts.find((a) => a.id === activeId) ?? accounts[0];
	if (!activeAcc) return null;
	const now = Date.now();
	const hasCooldown = Boolean(activeAcc.cooldownUntil && activeAcc.cooldownUntil > now);
	const allBlocked = accounts.every((a) => !a.enabled || a.authRequired || Boolean(a.cooldownUntil && a.cooldownUntil > now));
	const dotColor = !activeAcc.enabled || allBlocked ? '#f59e0b' : activeAcc.authRequired ? '#ef4444' : hasCooldown ? '#f59e0b' : '#10b981';
	const pFrac = activeAcc.quota?.primary?.remainingFraction;
	const pct = typeof pFrac === 'number' && Number.isFinite(pFrac) ? Math.max(0, Math.min(100, Math.round(pFrac * 100))) : null;
	const pctColor = pct === null ? undefined : pct <= 20 ? '#ef4444' : pct <= 50 ? '#f59e0b' : '#10b981';
	const shortName = activeAcc.email ? activeAcc.email.split('@')[0] : activeAcc.alias;
	const emailPart = activeAcc.email ? ' (' + activeAcc.email + ')' : '';
	const pctPart = pct !== null ? ' ? 5h ' + pct + '%' : '';
	const title = 'OpenAI Codex (' + accounts.length + ') ? ' + activeAcc.alias + emailPart + pctPart;
	return h(Button,
		{
			variant: 'pill',
			title,
			className: 'agy-btn agy-session-status-btn',
			onClick: onOpen,
		},
		h('span', { style: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', background: dotColor, flexShrink: 0 } }),
		h('span', { className: 'agy-session-status-label' }, 'Codex ? ' + shortName),
		pct !== null && activeAcc.enabled && !activeAcc.authRequired
			? h('span', { className: 'agy-session-status-label', style: { color: pctColor, fontWeight: 700, fontSize: '10.5px' } }, pct + '%')
			: null,
	);
}

export function createSessionStatus(locale: LocaleLike, SettingsSection: SettingsSectionComponent): () => unknown {
	return function AgySessionStatus(): unknown {
		const hostIdRef = useRef<string | null>(null);
		if (hostIdRef.current === null) {
			hostIdRef.current = 'host_' + Math.random().toString(36).slice(2);
		}
		const hostId = hostIdRef.current;

		const [isPrimaryHost, setIsPrimaryHost] = useState<boolean>(() => {
			if (modalHostManager.activeId === null) {
				modalHostManager.activeId = hostId;
				return true;
			}
			return modalHostManager.activeId === hostId;
		});
		useEffect(() => {
			return modalHostManager.register(hostId, setIsPrimaryHost);
		}, [hostId]);

		const [isModalOpen, setIsModalOpen] = useState(agyModalStore.open);
		useEffect(() => {
			return agyModalStore.subscribe(() => {
				setIsModalOpen(agyModalStore.open);
			});
		}, []);

		const t = useAgyTranslation(locale);
		const { status } = useAgyStatus();
		// Wall-clock tick: cooldown dots derive from Date.now() and the payload
		// does not change when a cooldown lapses.
		const [, setTimeTick] = useState(0);
		useEffect(() => {
			const timer = setInterval(() => setTimeTick((n) => n + 1), 30_000);
			return () => clearInterval(timer);
		}, []);

		const pool = status?.pool;
		const accounts = pool?.accounts ?? [];
		const rawActiveId = pool?.activeAccountId ?? pool?.lastActiveAccountId ?? pool?.activeAccountIds?.google ?? pool?.primaryAccountId;
		// Display EXACTLY the server-scheduled account — same semantics as the
		// console's per-card "当前使用" badge.
		const activeAcc = rawActiveId !== undefined ? accounts.find((a) => a.id === rawActiveId) : undefined;
		const activeAuthRequired = activeAcc?.authRequired === true;
		const activeHasCooldown = activeAcc ? Object.entries(activeAcc.cooldowns ?? {}).some(([, cd]) => cd && cd.cooldownUntil > Date.now()) : false;
		const allInCooldown = accounts.length > 0 && accounts.every((a) => !a.enabled || a.authRequired || Object.entries(a.cooldowns ?? {}).some(([, cd]) => cd && cd.cooldownUntil > Date.now()));
		const isAuthed = status?.auth?.phase === 'ok' || accounts.length > 0;
		const color = status === null ? '#64748b' : status.dormantReason ? '#f59e0b' : allInCooldown ? '#f59e0b' : activeAuthRequired ? '#ef4444' : activeHasCooldown ? '#f59e0b' : isAuthed ? '#10b981' : '#f59e0b';

		const legacyDefault = activeAcc && activeAcc.defaultAlias === undefined && activeAcc.systemHome && activeAcc.alias === '主账号 (系统登录)';
		const displayAlias = activeAcc ? (activeAcc.defaultAlias || legacyDefault
			? activeAcc.systemHome ? t('account.defaultAlias') : t('account.aliasDefault', { number: accounts.indexOf(activeAcc) + 1 })
			: activeAcc.alias) : '';
		const tightestPct = (q?: FamilyQuotaInfo): number | null => {
			if (!q) return null;
			const fracs = [q.remainingFraction, q.weeklyFraction].filter(
				(v): v is number => typeof v === 'number' && Number.isFinite(v),
			);
			if (fracs.length === 0) return null;
			return Math.max(0, Math.min(100, Math.round(Math.min(...fracs) * 100)));
		};
		const lastFam = status?.lastRun?.model ? modelFamilyOf(status.lastRun.model) : 'google';
		const targetFam: ModelFamily = lastFam !== 'unknown' && activeAcc?.quotas?.[lastFam] ? lastFam : 'google';
		const activePct = tightestPct(activeAcc?.quotas?.[targetFam]) ?? tightestPct(activeAcc?.quotas?.google);
		const geminiPct = tightestPct(activeAcc?.quotas?.google);
		const claudePct = tightestPct(activeAcc?.quotas?.anthropic);
		const quotaSummary = [
			geminiPct !== null ? `Gemini ${geminiPct}%` : '',
			claudePct !== null ? `Claude ${claudePct}%` : '',
		].filter(Boolean).join(' · ');
		// Only an ELIGIBLE account may be announced as "in use".
		const activeEligible = activeAcc !== undefined && activeAcc.enabled && !activeAcc.authRequired;
		const activeDetail = activeAcc !== undefined && activeEligible
			? ` · ${t('status.inUse')}: ${displayAlias}${activeAcc.email ? ` (${activeAcc.email})` : ''}${quotaSummary ? ` · ${quotaSummary}` : activePct !== null ? ` · ${activePct}%` : ''}`
			: '';
		const badgeTitle = status === null
			? t('header.badgeLoading')
			: `${t('header.badgeTitle', { count: accounts.length })}${activeDetail}`;
		const buttonLabel = status === null
			? 'AGY'
			: displayAlias ? `AGY · ${displayAlias}` : `AGY (${accounts.length})`;
		const pctColor = activePct === null ? undefined : activePct <= 20 ? '#ef4444' : activePct <= 50 ? '#f59e0b' : '#10b981';

		const badge = h(Button,
			{
				variant: 'pill',
				title: badgeTitle,
				className: 'agy-btn agy-session-status-btn',
				onClick: () => {
					modalHostManager.claim(hostId);
					agyModalStore.setOpen(true, 'agy');
				},
			},
			h('span', { style: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', background: color, flexShrink: 0 } }),
			h('span', { className: 'agy-session-status-label' }, buttonLabel),
			activePct !== null && activeEligible
				? h('span', { className: 'agy-session-status-label', style: { color: pctColor, fontWeight: 700, fontSize: '10.5px' } }, `${activePct}%`)
				: null,
		);
		const modalPortal = isPrimaryHost && isModalOpen ? portalToBody(h(ConsoleDialog, { t, SettingsSection })) : null;
		if (!isUiVisible(status, 'showHeaderBadge')) {
			return modalPortal;
		}
		const codexBadge = renderCodexBadge(status?.codexPool, () => {
			modalHostManager.claim(hostId);
			agyModalStore.setOpen(true, 'codex');
		});
		return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
			badge,
			codexBadge,
			modalPortal,
		);
	};
}

function ConsoleDialog({ t, SettingsSection }: { t: (key: any, params?: Record<string, unknown>) => string; SettingsSection: SettingsSectionComponent }): unknown {
	return h(Modal, {
		heading: h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
			agyIcon(18),
			h('strong', { id: 'agy-console-title', style: { fontSize: '14.5px', fontWeight: 700, color: 'var(--agy-text-primary)' } }, t('console.title')),
		),
		closeLabel: t('console.close'),
		ariaLabelledby: 'agy-console-title',
		onClose: () => agyModalStore.setOpen(false),
		children: h(SettingsSection, { isModal: true, onClose: () => agyModalStore.setOpen(false) }),
	});
}
