/**
 * Chat deletion (browser half).
 *
 * Contributes one row to the Session menu ("Delete permanently…") and a
 * frame-wide confirmation dialog. Confirming posts to the Host's
 * `/chat-delete/delete` route, then refreshes the Session roster so the row
 * disappears without a reload.
 *
 * The row lives in the legacy `sidebar.workspaces.session.menu.item` seat,
 * which the workspace owner renders before its built-in Archive action. The
 * dialog and its notice live in `shell.overlay`: they must outlive the menu
 * that raised them.
 */

window.__ModuleLoader__.load({
  id: '@local/chat-delete',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // Primitives are a baseline external of the Module Loader. Resolve them
    // defensively: a missing primitive degrades this plugin's chrome, never
    // the slot entry.
    let primitives = {};
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives') || {};
    } catch {
      primitives = {};
    }
    const { MenuItemButton, Modal, Button } = primitives;

    const NS = 'chatDelete';
    const ROUTE = 'chat-delete/delete';

    const EN = {
      'menu.delete': 'Delete permanently…',
      'confirm.title': 'Delete chat permanently',
      'confirm.desc': 'Permanently delete "{title}"? Its messages, files, and history are removed from this device. This cannot be undone.',
      'confirm.action': 'Delete permanently',
      'confirm.pending': 'Deleting…',
      'confirm.note': 'Archiving hides a chat; deleting removes it from disk.',
      'cancel': 'Cancel',
      'toast.deleted': 'Deleted "{title}"',
      'error.active': 'This chat is open. Switch to another chat, then delete it.',
      'error.notFound': 'This chat no longer exists.',
      'error.failed': 'The chat could not be deleted.',
    };
    const ZH = {
      'menu.delete': '永久删除…',
      'confirm.title': '永久删除对话',
      'confirm.desc': '永久删除“{title}”？它的消息、文件和记录将从本机移除，且无法恢复。',
      'confirm.action': '永久删除',
      'confirm.pending': '正在删除…',
      'confirm.note': '归档只会隐藏对话；删除会把它从磁盘移除。',
      'cancel': '取消',
      'toast.deleted': '已删除“{title}”',
      'error.active': '该对话正在打开。请切换到其他对话后再删除。',
      'error.notFound': '该对话已不存在。',
      'error.failed': '删除对话失败。',
    };

    /** Minimal observables snapshot: the shape slot hooks read. */
    function createStore(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => value,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        set: (next) => {
          if (Object.is(next, value)) return;
          value = next;
          for (const listener of [...listeners]) listener();
        },
      };
    }

    /** Fallback menu row matching the shared menu's rhythm without its primitives. */
    function FallbackMenuItem({ onSelect, children }) {
      return h('button', {
        type: 'button',
        role: 'menuitem',
        style: {
          display: 'flex',
          alignItems: 'center',
          width: '100%',
          minHeight: '32px',
          margin: '0',
          padding: '0 10px',
          border: 'none',
          borderRadius: '6px',
          background: 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
        },
        onClick: onSelect,
      }, children);
    }

    /** Fallback modal with Escape handling and a focus-safe backdrop. */
    function FallbackModal({ open, onClose, title, description, footer, closeLabel, children }) {
      React.useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => { if (event.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => { window.removeEventListener('keydown', onKey); };
      }, [open, onClose]);
      if (!open) return null;
      return h('div', {
        style: {
          position: 'fixed', inset: 0, zIndex: 1000,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(0, 0, 0, 0.4)',
          // shell.overlay is a click-through layer; a dialog opts back in.
          pointerEvents: 'auto',
        },
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
      }, h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        style: {
          width: 'min(460px, 92vw)', padding: '20px', borderRadius: '12px',
          background: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)',
          border: '1px solid var(--dsw-alias-border-l1)',
          boxShadow: '0 16px 48px rgba(0, 0, 0, 0.28)',
        },
      },
      h('h2', { style: { margin: '0 0 8px', fontSize: '16px', fontWeight: 600 } }, title),
      description === undefined ? null : h('p', {
        style: { margin: '0 0 12px', fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      }, description),
      children,
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '18px' } }, footer)));
    }

    /** Fallback action button (outline style, optional danger tint). */
    function FallbackButton({ onClick, disabled, danger, children }) {
      return h('button', {
        type: 'button',
        disabled,
        onClick,
        style: {
          minHeight: '32px', padding: '0 14px', borderRadius: '8px',
          border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
          color: danger ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
          font: 'inherit', fontSize: '13px', cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.6 : 1,
        },
      }, children);
    }

    const Dialog = Modal === undefined ? FallbackModal : Modal;

    /** Outline action button: the host primitive when present, else an equivalent control. */
    function ActionButton({ onClick, disabled, danger = false, children }) {
      if (Button === undefined) return h(FallbackButton, { onClick, disabled, danger }, children);
      return h(Button, {
        variant: 'outline',
        disabled,
        onClick,
        ...(danger ? { style: { color: 'var(--dsw-alias-state-error-primary)' } } : {}),
      }, children);
    }

    /** One destructive label, tinted like the host's danger actions. */
    function dangerLabel(text) {
      return h('span', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, text);
    }

    /** The Session-menu row: opens the confirmation with the captured chat. */
    function DeleteRow({ sessionId, displayTitle, useMenuOpenState, requestDelete, t }) {
      const [, setMenuOpen] = useMenuOpenState();
      const label = dangerLabel(t('menu.delete'));
      const onSelect = () => {
        setMenuOpen(false);
        requestDelete(sessionId, displayTitle);
      };
      if (MenuItemButton === undefined) return h(FallbackMenuItem, { onSelect }, label);
      return h(MenuItemButton, { separatorBefore: true, onSelect }, label);
    }

    /** Renders the pending request, or nothing. */
    function DeleteDialog({ useDeleteRequest, performDelete, dismissDelete, t }) {
      const request = useDeleteRequest((value) => value);
      if (request === null) return null;
      return h(DeleteForm, {
        key: request.sessionId,
        request,
        performDelete,
        onSettled: dismissDelete,
        t,
      });
    }

    /** One request's dialog; busy and error state die with it. */
    function DeleteForm({ request, performDelete, onSettled, t }) {
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const close = () => { if (!busy) onSettled(); };
      const confirm = () => {
        setBusy(true);
        setError(null);
        performDelete(request.sessionId, request.title).then(() => {
          setBusy(false);
          onSettled();
        }).catch((reason) => {
          setBusy(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };
      const footer = h(React.Fragment, null,
        h(ActionButton, { onClick: close, disabled: busy }, t('cancel')),
        h(ActionButton, { onClick: confirm, disabled: busy, danger: true }, t('confirm.action')));
      return h(Dialog, {
        open: true,
        onClose: close,
        closeLabel: t('cancel'),
        title: t('confirm.title'),
        description: t('confirm.desc', { title: request.title }),
        footer,
      },
      h('p', {
        style: { margin: '0', fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      }, t('confirm.note')),
      busy ? h('div', { role: 'status', style: { marginTop: '10px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' } }, t('confirm.pending')) : null,
      error === null ? null : h('div', {
        role: 'alert',
        style: { marginTop: '10px', fontSize: '13px', color: 'var(--dsw-alias-state-error-primary)' },
      }, error));
    }

    /** Small frame-wide notice after a successful delete. */
    function DeleteToast({ useDeleteNotice, clearDeleteNotice, t }) {
      const notice = useDeleteNotice((value) => value);
      React.useEffect(() => {
        if (notice === null) return undefined;
        const timer = window.setTimeout(clearDeleteNotice, 5000);
        return () => { window.clearTimeout(timer); };
      }, [notice, clearDeleteNotice]);
      if (notice === null) return null;
      return h('div', {
        role: 'status',
        style: {
          position: 'fixed', left: '50%', bottom: '28px', transform: 'translateX(-50%)',
          zIndex: 1100, padding: '10px 16px', borderRadius: '10px',
          background: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)',
          border: '1px solid var(--dsw-alias-border-l1)', fontSize: '13px',
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.22)',
        },
      }, t('toast.deleted', { title: notice.title }));
    }

    /** Map a Host refusal code to localized copy, else keep the Host message. */
    function failureMessage(code, message, t) {
      if (code === 'chat-delete/active') return t('error.active');
      if (code === 'chat-delete/not-found') return t('error.notFound');
      return message === '' ? t('error.failed') : message;
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const deleteRequest = createStore(null);
        const deleteNotice = createStore(null);
        const sessions = ctx.get('sessions');

        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'chat-delete: dictionaries');

        const requestDelete = (sessionId, title) => {
          deleteRequest.set({ sessionId, title: title === '' ? sessionId : title });
        };
        const dismissDelete = () => { deleteRequest.set(null); };
        const clearDeleteNotice = () => { deleteNotice.set(null); };

        const performDelete = async (sessionId, title) => {
          let response;
          try {
            response = await fetch(ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId }),
            });
          } catch (error) {
            throw new Error(`Chat deletion is unavailable: ${String(error)}`);
          }
          const payload = await response.json().catch(() => null);
          if (!response.ok || payload === null || payload.ok !== true) {
            throw new Error(failureMessage(
              payload && typeof payload.code === 'string' ? payload.code : '',
              payload && typeof payload.message === 'string' ? payload.message : `HTTP ${String(response.status)}`,
              ctx.locale.bind(NS),
            ));
          }
          // The roster is a Host read; refresh it so the row disappears now.
          try {
            await sessions?.refresh();
          } catch {
            // The delete already succeeded; a refresh failure only delays the row.
          }
          deleteNotice.set({ title, at: Date.now() });
        };

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'chat-delete.menu',
          order: 550,
          locale: NS,
          inject: () => ({ requestDelete }),
        }, DeleteRow));

        ctx.slots.inject('shell.overlay', function* overlayEntries() {
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'chat-delete.dialog',
            locale: NS,
            inject: () => ({
              hooks: { deleteRequest },
              performDelete,
              dismissDelete,
            }),
          }, DeleteDialog);
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'chat-delete.toast',
            locale: NS,
            inject: () => ({
              hooks: { deleteNotice },
              clearDeleteNotice,
            }),
          }, DeleteToast);
        });
      },
    };
  },
});
