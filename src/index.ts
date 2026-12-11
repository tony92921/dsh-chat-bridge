/**
 * Host half: history-import Remote service + browser-guest session snapshot.
 *
 * The guest itself is a renderer-side `<webview>` driven entirely from the
 * plugin's client half: the harness utility process that runs this host half has
 * no Electron main-process access, so it cannot reach the guest's
 * `webContents`. All this half owns is the persisted login snapshot the guest
 * restores before navigation and reports back afterwards.
 */
import type { Context } from '@deepseek-ai/cordis'
import { applyHistoryHost } from './host/history-service'
import { applyGuestSessionHost } from './host/guest-session'

/** Package name, Client factory id and root Loader row id. */
export const name = 'dsh-chat-bridge'
// Keep the diagnostic endpoint visible even if a core import dependency is not ready.
// Import dependencies are resolved through public get() before any side effect.
export const inject = ['typert', 'webServer']

export async function apply(ctx: Context): Promise<void> {
  applyHistoryHost(ctx)
  applyGuestSessionHost(ctx)
}
