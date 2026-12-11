import type { ReactNode } from 'react'
import type { Translate } from '../presentation'
import type { ChatBridgeController, WebCaptureState } from '../state/controller'
import { Modal } from './Modal'
import { ErrorBanner } from './Notices'

/** Page text is rendered as text nodes; website HTML never enters the host DOM. */
export function WebCaptureDialog({ t, controller, capture }: {
  t: Translate; controller: ChatBridgeController; capture: WebCaptureState
}): ReactNode {
  const snapshot = capture.built?.snapshot
  const saving = capture.phase === 'saving'
  return <Modal title={t('capture.title')} closeLabel={t('dialog.close')} className="dshcb-archive-dialog"
    onClose={() => { controller.closeWebCapture() }}
    actions={<>
      <button type="button" className="dshcb-button" disabled={saving}
        onClick={() => { controller.closeWebCapture() }}>{t('dialog.cancel')}</button>
      {capture.phase === 'error' || (capture.phase === 'ready' && capture.workspaces === undefined) ? <>
        <button type="button" className="dshcb-button" onClick={() => { void controller.captureWebConversation() }}>{t('common.retry')}</button>
        <button type="button" className="dshcb-button" onClick={() => { controller.closeWebCapture(); controller.openImport() }}>{t('capture.manual')}</button>
      </> : null}
      {snapshot === undefined ? null : <button type="button" className="dshcb-button dshcb-button-primary"
        disabled={saving || !capture.acceptedScope || capture.acceptContext !== true || capture.workspaceId === undefined}
        onClick={() => { void controller.saveWebCaptureToWork() }}>{t(saving ? 'capture.saving' : 'quick.create')}</button>}
    </>}>
    {capture.phase === 'loading' ? <p role="status">{t('capture.loading')}</p> : null}
    {saving ? <p role="status">{t('quick.progress')}</p> : null}
    {capture.error === undefined ? null : <ErrorBanner t={t} error={capture.error} />}
    {capture.noticeKey === undefined ? null : <p className="dshcb-warnings">{t(capture.noticeKey)}</p>}
    {snapshot === undefined ? null : <>
      <div className="dshcb-field">
        <label className="dshcb-label" htmlFor="dshcb-capture-title">{t('import.titleField')}</label>
        <input id="dshcb-capture-title" className="dshcb-input" value={capture.title} disabled={saving}
          onChange={event => { controller.setWebCaptureTitle(event.target.value) }} />
      </div>
      <p className="dshcb-card-hint">{snapshot.source.url}</p>
      <ul className="dshcb-warnings"><li>{t('capture.scopeNote')}</li><li>{t('capture.exclusions')}</li></ul>
      <label className="dshcb-label" htmlFor="dshcb-capture-workspace">{t('work.chooseWorkspace')}</label>
      <select id="dshcb-capture-workspace" className="dshcb-input" value={capture.workspaceId ?? ''} disabled={saving}
        onChange={event => { controller.chooseWebCaptureWorkspace(event.target.value) }}>
        <option value="">{t('work.chooseWorkspace')}</option>
        {capture.workspaces?.map(item => <option key={item.id} value={item.id}>{item.title} — {item.path}</option>)}
      </select>
      {capture.workspaces?.length === 0 ? <p className="dshcb-card-hint">{t('work.noWorkspace')}</p> : null}
      {/* The scope and context acknowledgements used to be checkboxes, then a
          standing paragraph. The reader asked for the paragraph to go: the two
          statements above already say what the scope is and what is missing, and
          what actually records that a capture is incomplete is the archive's own
          `completeness: partial`, not a line of prose repeated on every save. */}
      {snapshot.history.kind !== 'messages' ? null : (
        <CaptureMessages t={t} controller={controller} capture={capture} />
      )}
    </>}
  </Modal>
}

/**
 * The captured message list with removal.
 *
 * A captured conversation is often longer than the work session needs, and the
 * one thing a reader can be certain about is which lines they do not want. Only
 * the snapshot passed to the repository narrows: the page is not re-read and
 * nothing is written until the reader saves, so leaving a message out is a
 * reversible preview edit rather than a destructive one.
 *
 * @param props - translate seat, controller, and the capture being reviewed.
 * @returns the list plus its removal controls.
 */
function CaptureMessages({ t, controller, capture }: {
  t: Translate; controller: ChatBridgeController; capture: WebCaptureState
}): ReactNode {
  const source = capture.source
  const built = capture.built
  if (source === undefined || built === undefined) return null
  if (built.snapshot.history.kind !== 'messages') return null
  const removed = new Set(capture.removedIds ?? [])
  const kept = built.snapshot.history.messages
  return (
    <div className="dshcb-preview-messages">
      <div className="dshcb-preview-head">
        <span className="dshcb-label">{t('import.previewMessages')}</span>
        {removed.size === 0 ? null : (
          <button type="button" className="dshcb-button" onClick={() => { controller.restoreCaptureMessages() }}>
            {t('import.restoreAll')}
          </button>
        )}
      </div>
      <ul className="dshcb-preview-list">
        {source.messages.map(message => {
          const gone = removed.has(message.id)
          const shown = kept.find(item => item.id === message.id)
          return (
            <li key={message.id} className={gone ? 'dshcb-preview-row dshcb-preview-row-gone' : 'dshcb-preview-row'}>
              <span className="dshcb-preview-role">
                {message.role === 'user' ? t('detail.role.user') : t('detail.role.assistant')}
              </span>
              <span className="dshcb-preview-text">{shown?.content ?? message.content}</span>
              <button
                type="button"
                className="dshcb-button"
                onClick={() => {
                  // Per row, so this undoes that row only. "Restore all" above is
                  // the one that resets the whole edit — using that here made a
                  // single mis-click throw away every other removal.
                  if (gone) void controller.restoreCaptureMessage(message.id)
                  else void controller.removeCaptureMessage(message.id)
                }}
              >
                {gone ? t('import.keepMessage') : t('import.removeMessage')}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
