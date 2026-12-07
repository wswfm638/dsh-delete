/**
 * Client half of the session-deleter bundle.
 *
 * Adds one "Delete session" row to a Session row's actions menu and a
 * confirmation dialog in the frame-wide overlay layer. The row menu unmounts
 * when it closes, so the dialog lives in `shell.overlay` and is driven by a
 * plugin-private request store.
 *
 * A bundle Client half cannot add a generated Remote namespace, so the delete
 * itself is one POST to the Host half's same-origin route.
 */
window.__ModuleLoader__.load({
  id: '@local/session-deleter',
  factory(require) {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    /** Client locale namespace for this bundle's visible text. */
    const NS = 'sessionDeleter'

    /** The Host half's delete route. */
    const ENDPOINT = '/_dsh/session-deleter/delete'

    /** Header that forces a CORS preflight no other origin can satisfy. */
    const HEADER = 'x-dsh-session-deleter'

    /** Failure codes the Host returns, each with its own localized sentence. */
    const KNOWN_CODES = new Set([
      'invalid', 'not-found', 'in-use', 'unsupported', 'unsafe-path', 'io', 'forbidden', 'internal',
    ])

    const DICT = {
      zh: {
        'menu.delete': '删除会话',
        'dialog.title': '删除会话',
        'dialog.desc': '“{title}”的聊天记录会从磁盘永久删除，无法恢复。',
        'dialog.hint': '仍在内存中打开的会话无法删除；若提示占用，请重启 DSH 后再试。',
        'dialog.cancel': '取消',
        'dialog.confirm': '永久删除',
        'dialog.deleting': '正在删除…',
        'error.invalid': '请求无效，未删除任何内容。',
        'error.not-found': '会话不存在或已被删除。',
        'error.in-use': '该会话仍在本进程中打开，无法删除。请重启 DSH 后再删除。',
        'error.unsupported': '当前会话存储后端不支持删除。',
        'error.unsafe-path': '存储路径校验未通过，已拒绝删除。',
        'error.io': '删除文件失败，请查看日志。',
        'error.forbidden': '请求被拒绝：缺少插件请求头。',
        'error.internal': '删除失败：{message}',
      },
      en: {
        'menu.delete': 'Delete session',
        'dialog.title': 'Delete session',
        'dialog.desc': 'The conversation in “{title}” is permanently removed from disk and cannot be recovered.',
        'dialog.hint': 'A session still loaded in this process cannot be deleted. If it reports as in use, restart DSH and try again.',
        'dialog.cancel': 'Cancel',
        'dialog.confirm': 'Delete permanently',
        'dialog.deleting': 'Deleting…',
        'error.invalid': 'The request was invalid; nothing was deleted.',
        'error.not-found': 'The session does not exist or was already deleted.',
        'error.in-use': 'This session is still loaded in this process. Restart DSH, then delete it.',
        'error.unsupported': 'The mounted session store does not support deletion.',
        'error.unsafe-path': 'The stored path failed validation, so nothing was deleted.',
        'error.io': 'The files could not be removed; see the Host log.',
        'error.forbidden': 'The request was rejected: the plugin header is missing.',
        'error.internal': 'Deletion failed: {message}',
      },
    }

    /** Component-local styles, inserted once per Client run. */
    const CSS = `
.dsh-sd-item {
  display: flex; align-items: center; gap: 8px; width: 100%; min-height: 30px;
  padding: 5px 10px; border: 0; border-radius: 8px; background: transparent;
  color: var(--dsw-alias-state-error-primary); font: inherit; font-size: 13px;
  line-height: 20px; text-align: left; cursor: pointer;
}
.dsh-sd-item:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
.dsh-sd-item:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-sd-itemIcon { flex: none; display: block; }
.dsh-sd-dialog {
  width: min(400px, calc(100vw - 48px)); margin: auto; padding: 0;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px;
  background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
  pointer-events: auto;
}
.dsh-sd-dialog::backdrop { background: rgba(0, 0, 0, 0.34); pointer-events: auto; }
.dsh-sd-dialogBody { padding: 18px 18px 8px; }
.dsh-sd-dialogTitle { margin: 0 0 10px; font-size: 15px; font-weight: 600; line-height: 22px; }
.dsh-sd-dialogText { margin: 0 0 8px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dsh-sd-dialogHint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-sd-dialogError { margin: 10px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.dsh-sd-dialogFooter {
  display: flex; justify-content: flex-end; gap: 8px;
  padding: 14px 18px 16px;
}
.dsh-sd-button {
  min-height: 30px; padding: 4px 14px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px;
}
.dsh-sd-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.dsh-sd-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-sd-button:disabled { opacity: 0.5; cursor: default; }
.dsh-sd-buttonDanger {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary); background: transparent;
}
.dsh-sd-buttonDanger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
`

    /**
     * One request-or-nothing store the menu row writes and the overlay reads.
     * @returns {{use: () => object|null, set: (value: object|null) => void}} its hook and writer.
     */
    function createPendingStore() {
      let value = null
      const listeners = new Set()
      const store = {
        get: () => value,
        set(next) {
          value = next
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch (error) {
              console.warn('session-deleter: pending listener failed', error)
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
      store.use = () => {
        const [snapshot, setSnapshot] = useState(() => store.get())
        useEffect(() => store.subscribe(() => { setSnapshot(store.get()) }), [])
        return snapshot
      }
      return store
    }

    /** The menu glyph: a bin with a lid line, drawn at the row's icon size. */
    function TrashGlyph(props) {
      return h('svg', {
        className: props.className,
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      },
      h('path', { d: 'M2.6 4.2h10.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      h('path', { d: 'M6.2 4.2V3.1a.9.9 0 0 1 .9-.9h1.8a.9.9 0 0 1 .9.9v1.1', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      h('path', { d: 'M4 4.2l.6 8.1a1.2 1.2 0 0 0 1.2 1.1h4.4a1.2 1.2 0 0 0 1.2-1.1l.6-8.1', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      h('path', { d: 'M6.7 7v3.7M9.3 7v3.7', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }))
    }

    /**
     * One row in a Session's actions menu.
     * @param {object} props - owner props plus this bundle's injected `t` and `openDelete`.
     * @returns {object} the menu row.
     */
    function DeleteSessionMenuItem(props) {
      const menu = typeof props.useMenuOpenState === 'function'
        ? props.useMenuOpenState()
        : Array.isArray(props.menuOpenState) ? props.menuOpenState : undefined
      const { t, openDelete } = props
      const sessionId = props.sessionId
      const displayTitle = typeof props.displayTitle === 'string' ? props.displayTitle : ''
      const onClick = () => {
        if (Array.isArray(menu) && typeof menu[1] === 'function') {
          try {
            menu[1](false)
          } catch (error) {
            console.warn('session-deleter: closing the menu failed', error)
          }
        }
        openDelete({ sessionId, displayTitle })
      }
      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'dsh-sd-item',
        onClick,
      }, h(TrashGlyph, { className: 'dsh-sd-itemIcon' }), h('span', null, t('menu.delete')))
    }

    /**
     * The frame-wide surface: nothing while no request is pending, otherwise
     * one dialog for that request.
     * @param {object} props - this bundle's injected service functions.
     * @returns {object|null} the open dialog, or null.
     */
    function DeleteSessionOverlay(props) {
      const request = props.usePending()
      if (request === null) return null
      return h(DeleteSessionDialog, {
        key: request.sessionId,
        request,
        t: props.t,
        performDelete: props.performDelete,
        settle: props.settle,
      })
    }

    /**
     * One request's confirmation: a native modal `<dialog>`, so focus trapping,
     * Escape handling, and the top layer come from the browser.
     * @param {object} props - the request, locale, delete hop, and settlement.
     * @returns {object} the dialog.
     */
    function DeleteSessionDialog({ request, t, performDelete, settle }) {
      const ref = useRef(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      useEffect(() => {
        const element = ref.current
        if (element === null || element.open === true) return undefined
        if (typeof element.showModal === 'function') {
          try {
            element.showModal()
            return undefined
          } catch (reason) {
            console.warn('session-deleter: showModal failed', reason)
          }
        }
        element.setAttribute('open', '')
        return undefined
      }, [])
      const close = () => {
        if (!busy) settle(null)
      }
      const confirm = () => {
        setBusy(true)
        setError(null)
        Promise.resolve()
          .then(() => performDelete(request.sessionId))
          .then(() => { settle(null) }, (reason) => {
            setBusy(false)
            setError(localizeFailure(reason, t))
          })
      }
      const title = request.displayTitle === '' ? request.sessionId : request.displayTitle
      return h('dialog', {
        ref,
        className: 'dsh-sd-dialog',
        'aria-labelledby': 'dsh-sd-dialog-title',
        onCancel: (event) => {
          event.preventDefault()
          close()
        },
        onClick: (event) => {
          if (event.target === event.currentTarget) close()
        },
      },
      h('div', { className: 'dsh-sd-dialogBody' },
        h('h2', { id: 'dsh-sd-dialog-title', className: 'dsh-sd-dialogTitle' }, t('dialog.title')),
        h('p', { className: 'dsh-sd-dialogText' }, t('dialog.desc', { title })),
        h('p', { className: 'dsh-sd-dialogHint' }, t('dialog.hint')),
        error === null ? null : h('p', { className: 'dsh-sd-dialogError', role: 'alert' }, error),
        busy ? h('p', { className: 'dsh-sd-dialogHint', role: 'status' }, t('dialog.deleting')) : null),
      h('div', { className: 'dsh-sd-dialogFooter' },
        h('button', {
          type: 'button', className: 'dsh-sd-button', disabled: busy, onClick: close,
        }, t('dialog.cancel')),
        h('button', {
          type: 'button',
          className: 'dsh-sd-button dsh-sd-buttonDanger',
          disabled: busy,
          onClick: confirm,
        }, t('dialog.confirm'))))
    }

    /**
     * Localize one failed delete.
     * @param {unknown} reason - thrown value carrying an optional `code`.
     * @param {(key: string, vars?: object) => string} t - namespace translator.
     * @returns {string} the sentence to show.
     */
    function localizeFailure(reason, t) {
      const code = typeof reason?.code === 'string' && KNOWN_CODES.has(reason.code) ? reason.code : 'internal'
      const message = reason instanceof Error ? reason.message : String(reason)
      return t(`error.${code}`, { message })
    }

    /**
     * Read a response body as JSON without throwing on an empty or non-JSON body.
     * @param {Response} response - the fetch response.
     * @returns {Promise<object|null>} the parsed body, or null.
     */
    async function readJson(response) {
      try {
        const text = await response.text()
        return text === '' ? null : JSON.parse(text)
      } catch {
        return null
      }
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiWorkspace'],
      /**
       * Register the dictionaries, styles, menu row, and confirmation surface.
       * @param {object} ctx - the browser plugin context.
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'session-deleter: dictionaries')
        ctx.effect(() => {
          const element = document.createElement('style')
          element.setAttribute('data-plugin', '@local/session-deleter')
          element.textContent = CSS
          document.head.append(element)
          return () => { element.remove() }
        }, 'session-deleter: styles')
        const t = ctx.locale.bind(NS)
        const pending = createPendingStore()
        const openDelete = (request) => {
          pending.set({ sessionId: request.sessionId, displayTitle: request.displayTitle })
        }

        /**
         * Tell the Session list what changed and, when the deleted Session is
         * the one on screen, open a New Session instead of leaving a dead one.
         * @param {string} sessionId - the deleted session.
         */
        const afterDelete = (sessionId) => {
          const sessions = ctx.sessions
          let current = false
          try {
            const info = sessions.retainInfo?.(sessionId)?.getSnapshot?.()
            current = (info?.retainedBy?.mainView ?? 0) > 0
          } catch (reason) {
            console.warn('session-deleter: retention lookup failed', reason)
          }
          if (current) {
            try {
              ctx.uiWorkspace.startSession()
            } catch (reason) {
              console.warn('session-deleter: leaving the deleted session failed', reason)
            }
          }
          try {
            const refreshed = sessions.refresh?.()
            if (refreshed !== undefined && typeof refreshed.catch === 'function') {
              refreshed.catch((reason) => { console.warn('session-deleter: session list refresh failed', reason) })
            }
          } catch (reason) {
            console.warn('session-deleter: session list refresh failed', reason)
          }
        }

        /**
         * Perform one delete through the Host route.
         * @param {string} sessionId - the session to remove.
         * @returns {Promise<object>} the Host outcome.
         */
        const performDelete = async (sessionId) => {
          const response = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [HEADER]: '1' },
            body: JSON.stringify({ sessionIds: [sessionId] }),
          })
          const payload = await readJson(response)
          const failure = Array.isArray(payload?.failed) ? payload.failed[0] : undefined
          if (!response.ok || payload?.ok !== true || failure !== undefined) {
            const error = new Error(
              failure?.message ?? payload?.error?.message ?? `the Host answered ${response.status}`,
            )
            error.code = failure?.code ?? payload?.error?.code ?? 'internal'
            throw error
          }
          afterDelete(sessionId)
          return payload
        }

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-deleter.delete',
          order: 500,
          label: () => t('menu.delete'),
          inject: () => ({ t, openDelete }),
        }, DeleteSessionMenuItem))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-deleter.dialog',
          order: 500,
          inject: () => ({ t, usePending: pending.use, performDelete, settle: pending.set }),
        }, DeleteSessionOverlay))
      },
    }
  },
})
