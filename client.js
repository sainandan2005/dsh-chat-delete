/**
 * Chat deletion (browser half).
 *
 * Contributes:
 * - one row to the Session menu ("Delete permanently…") with a confirmation
 *   dialog;
 * - one sidebar-foot action that purges every archived chat at once, with a
 *   confirmation that names the count;
 * - one frame-wide notice.
 *
 * Deleting goes through the shipped archive flow first: that stops a running
 * turn, and — when the chat is the one on screen — clears the selection, so the
 * UI never keeps pointing at a log the Host is about to remove. Confirming then
 * posts to `/chat-delete/delete` and refreshes the Session roster so rows
 * disappear without a reload.
 *
 * The row lives in the legacy `sidebar.workspaces.session.menu.item` seat. The
 * bulk action lives in `sidebar.footer.action`, beside Settings. Dialogs and the
 * notice live in `shell.overlay`: they must outlive the control that raised them.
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
    const ARCHIVED_ROUTE = 'chat-delete/archived';

    const EN = {
      'menu.delete': 'Delete permanently…',
      'confirm.title': 'Delete chat permanently',
      'confirm.desc': 'Permanently delete "{title}"? Its messages, files, and history are removed from this device. This cannot be undone.',
      'confirm.action': 'Delete permanently',
      'confirm.pending': 'Deleting…',
      'confirm.note': 'Archiving hides a chat; deleting removes it from disk. A response that is still running is stopped first.',
      'cancel': 'Cancel',
      'toast.deleted': 'Deleted "{title}"',
      'bulk.action': 'Delete archived chats',
      'bulk.title': 'Delete {count} archived chats permanently',
      'bulk.desc': 'Permanently delete {count} archived chats? Their messages, files, and history are removed from this device. This cannot be undone.',
      'bulk.pending': 'Deleting {done} of {total}…',
      'bulk.done': 'Deleted {deleted} of {total} archived chats',
      'bulk.donePartial': 'Deleted {deleted} of {total} archived chats; {failed} could not be removed',
      'error.running': 'This chat is still finishing a response. Stop it, then delete the chat.',
      'error.notFound': 'This chat no longer exists.',
      'error.failed': 'The chat could not be deleted.',
    };
    const ZH = {
      'menu.delete': '永久删除…',
      'confirm.title': '永久删除对话',
      'confirm.desc': '永久删除“{title}”？它的消息、文件和记录将从本机移除，且无法恢复。',
      'confirm.action': '永久删除',
      'confirm.pending': '正在删除…',
      'confirm.note': '归档只会隐藏对话；删除会把它从磁盘移除。仍在生成的回复会先被停止。',
      'cancel': '取消',
      'toast.deleted': '已删除“{title}”',
      'bulk.action': '删除已归档对话',
      'bulk.title': '永久删除 {count} 个已归档对话',
      'bulk.desc': '永久删除 {count} 个已归档对话？它们的消息、文件和记录将从本机移除，且无法恢复。',
      'bulk.pending': '正在删除第 {done} / {total} 个…',
      'bulk.done': '已删除 {deleted} / {total} 个已归档对话',
      'bulk.donePartial': '已删除 {deleted} / {total} 个已归档对话；{failed} 个未能删除',
      'error.running': '该对话仍在生成回复。请先停止，然后再删除。',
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

    /** Trash glyph for the foot action; inherits the current color. */
    function TrashIcon({ size }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
        fill: 'none', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round',
      },
      h('path', { d: 'M3.5 4.5h9' }),
      h('path', { d: 'M6.5 4.5V3h3v1.5' }),
      h('path', { d: 'M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2' }));
    }

    /**
     * The sidebar-foot action: purge every archived chat. Renders nothing while
     * the archived set is empty, so it never advertises a no-op.
     *
     * Two filters keep it honest: the Host's report of which archived ids still
     * have a transcript (a resident ghost's archive entry only hides a row the
     * Host cannot unload), and this page's own record of chats it deleted but
     * could not unload.
     */
    function BulkFooterAction({
      wide, useWorkspaces, useGhosted, useArchivedLive, refreshArchivedLive, requestBulkPurge, t,
    }) {
      const archivedIds = useWorkspaces((snapshot) => snapshot.archivedSessionIds ?? []);
      const ghosted = useGhosted((value) => value);
      const known = useArchivedLive((value) => value);
      const archivedKey = archivedIds.join(',');
      React.useEffect(() => {
        void refreshArchivedLive();
      }, [archivedKey, refreshArchivedLive]);
      if (known === null) return null;
      const liveArchived = archivedIds.filter((sessionId) => known.has(sessionId) && !ghosted.has(sessionId));
      if (liveArchived.length === 0) return null;
      const title = t('bulk.title', { count: liveArchived.length });
      const onSelect = () => { requestBulkPurge(liveArchived); };
      if (!wide) {
        return h('button', {
          type: 'button',
          title,
          'aria-label': title,
          onClick: onSelect,
          style: {
            width: '32px', height: '32px', display: 'flex', alignItems: 'center', justifyContent: 'center',
            border: 'none', borderRadius: '8px', background: 'transparent', cursor: 'pointer',
            color: 'var(--dsw-alias-label-secondary)',
          },
        }, h(TrashIcon, { size: 16 }));
      }
      return h('button', {
        type: 'button',
        title,
        onClick: onSelect,
        style: {
          display: 'flex', alignItems: 'center', gap: '8px',
          width: '100%', minHeight: '32px', padding: '0 10px',
          border: 'none', borderRadius: '8px', background: 'transparent', cursor: 'pointer',
          color: 'var(--dsw-alias-label-secondary)', font: 'inherit', textAlign: 'left',
        },
      }, h(TrashIcon, { size: 16 }), h('span', null, t('bulk.action')));
    }

    /** Renders the pending single-chat request, or nothing. */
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

    /** Renders the pending bulk request, or nothing. */
    function BulkDialog({ useBulkRequest, purgeOne, refreshSessions, showNotice, markHidden, dismissBulk, t }) {
      const request = useBulkRequest((value) => value);
      if (request === null) return null;
      return h(BulkForm, {
        key: request.sessionIds.join(','),
        request,
        purgeOne,
        refreshSessions,
        showNotice,
        markHidden,
        onSettled: dismissBulk,
        t,
      });
    }

    /**
     * One bulk request's dialog. The purge runs one id at a time through the
     * same Host route, so a single locked log does not abort the batch.
     */
    function BulkForm({ request, purgeOne, refreshSessions, showNotice, markHidden, onSettled, t }) {
      const total = request.sessionIds.length;
      const [busy, setBusy] = React.useState(false);
      const [done, setDone] = React.useState(0);
      const [finished, setFinished] = React.useState(false);
      const [error, setError] = React.useState(null);
      const close = () => { if (!busy) onSettled(); };
      const confirm = async () => {
        setBusy(true);
        setError(null);
        const failures = [];
        for (let index = 0; index < request.sessionIds.length; index += 1) {
          const sessionId = request.sessionIds[index];
          try {
            const payload = await purgeOne(sessionId);
            if (payload !== null && payload.hidden > 0) markHidden(sessionId);
          } catch (reason) {
            failures.push({
              id: sessionId,
              message: reason instanceof Error ? reason.message : String(reason),
            });
          }
          setDone(index + 1);
        }
        try {
          await refreshSessions();
        } catch {
          // The deletes already landed; a refresh failure only delays the rows.
        }
        void refreshArchivedLive();
        const deleted = total - failures.length;
        showNotice({
          message: failures.length === 0
            ? t('bulk.done', { deleted, total })
            : t('bulk.donePartial', { deleted, total, failed: failures.length }),
        });
        setBusy(false);
        setFinished(true);
        if (failures.length === 0) {
          onSettled();
          return;
        }
        // Keep the dialog open to explain what survived; the retry is a fresh
        // selection because the counts this request captured are now stale.
        setError(`${t('bulk.donePartial', { deleted, total, failed: failures.length })}: `
          + failures.map((failure) => failure.message).join(' '));
      };
      const footer = finished
        ? h(ActionButton, { onClick: close }, t('cancel'))
        : h(React.Fragment, null,
          h(ActionButton, { onClick: close, disabled: busy }, t('cancel')),
          h(ActionButton, { onClick: confirm, disabled: busy, danger: true }, t('confirm.action')));
      return h(Dialog, {
        open: true,
        onClose: close,
        closeLabel: t('cancel'),
        title: t('bulk.title', { count: total }),
        description: t('bulk.desc', { count: total }),
        footer,
      },
      h('p', {
        style: { margin: '0', fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      }, t('confirm.note')),
      busy ? h('div', { role: 'status', style: { marginTop: '10px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' } }, t('bulk.pending', { done, total })) : null,
      error === null ? null : h('div', {
        role: 'alert',
        style: { marginTop: '10px', fontSize: '13px', color: 'var(--dsw-alias-state-error-primary)' },
      }, error));
    }

    /** Small frame-wide notice after a delete or a bulk purge. */
    function DeleteToast({ useDeleteNotice, clearDeleteNotice }) {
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
      }, notice.message);
    }

    /** Map a Host refusal code to localized copy, else keep the Host message. */
    function failureMessage(code, message, t) {
      if (code === 'chat-delete/running' || code === 'chat-delete/active') return t('error.running');
      if (code === 'chat-delete/not-found') return t('error.notFound');
      return message === '' ? t('error.failed') : message;
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const deleteRequest = createStore(null);
        const bulkRequest = createStore(null);
        const deleteNotice = createStore(null);
        // Chats this app session deleted whose Session the Host could not unload:
        // the Host keeps their archive entry only to hide the row, so the bulk
        // action must not count them as still-archived work.
        const ghosted = createStore(new Set());
        // The Host's report of archived ids that still have a transcript, so the
        // bulk action never offers a chat the delete would only mark hidden.
        const archivedLive = createStore(null);
        // Resolved per call, not at apply time: a service that mounts later
        // must still be found, and a missing one only degrades the extras.
        const sessions = () => ctx.get('sessions');
        // The shipped workspace flow: archiving stops a running turn and clears
        // the selection when the chat is the one on screen.
        const uiWorkspace = () => ctx.get('uiWorkspace');
        const t = ctx.locale.bind(NS);

        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'chat-delete: dictionaries');

        const requestDelete = (sessionId, title) => {
          deleteRequest.set({ sessionId, title: title === '' ? sessionId : title });
        };
        const requestBulkPurge = (sessionIds) => {
          if (!Array.isArray(sessionIds) || sessionIds.length === 0) return;
          bulkRequest.set({ sessionIds: [...sessionIds] });
        };
        const dismissDelete = () => { deleteRequest.set(null); };
        const dismissBulk = () => { bulkRequest.set(null); };
        const clearDeleteNotice = () => { deleteNotice.set(null); };
        const markHidden = (sessionId) => {
          const current = ghosted.getSnapshot();
          if (current.has(sessionId)) return;
          ghosted.set(new Set([...current, sessionId]));
        };

        /** One delete request; the object it rejects with carries the Host code. */
        const purgeOne = async (sessionId) => {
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
            const failure = new Error(failureMessage(
              payload && typeof payload.code === 'string' ? payload.code : '',
              payload && typeof payload.message === 'string' ? payload.message : `HTTP ${String(response.status)}`,
              t,
            ));
            failure.code = payload && typeof payload.code === 'string' ? payload.code : '';
            throw failure;
          }
          return payload;
        };

        const refreshSessions = () => sessions()?.refresh();

        /** Re-read which archived chats still exist; the footer hides until known. */
        const refreshArchivedLive = async () => {
          try {
            const response = await fetch(ARCHIVED_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            });
            const payload = await response.json().catch(() => null);
            if (!response.ok || payload === null || payload.ok !== true || !Array.isArray(payload.ids)) return;
            archivedLive.set(new Set(payload.ids));
          } catch {
            // The footer stays hidden; the single-chat delete is unaffected.
          }
        };
        void refreshArchivedLive();

        const performDelete = async (sessionId, title) => {
          // Archive first so the UI stops showing a conversation whose log is
          // about to disappear. The Host delete is authoritative, so a refusal
          // here must not cancel it; a running turn is stopped by the Host.
          try {
            await uiWorkspace()?.archiveSession(sessionId, { stopActivity: true });
          } catch {
            // The row may already be archived or unknown; the delete reports it.
          }
          const payload = await purgeOne(sessionId);
          if (payload !== null && payload.hidden > 0) markHidden(sessionId);
          try {
            await refreshSessions();
          } catch {
            // The delete already succeeded; a refresh failure only delays the row.
          }
          void refreshArchivedLive();
          deleteNotice.set({ message: t('toast.deleted', { title }) });
        };

        const showNotice = (notice) => { deleteNotice.set(notice); };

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

        // The bulk surfaces are additive. A slot this plugin cannot mount must
        // never take the single-chat delete down with it, so each registration
        // is isolated: the failure degrades to "no bulk delete", not "no delete".
        try {
          ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
            name: 'sidebar.footer.action',
            id: 'chat-delete.bulk',
            order: 900,
            locale: NS,
            inject: () => ({
              hooks: { ghosted, archivedLive },
              requestBulkPurge,
              refreshArchivedLive,
            }),
          }, BulkFooterAction));
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: 'chat-delete.bulk-dialog',
            locale: NS,
            inject: () => ({
              hooks: { bulkRequest },
              purgeOne,
              refreshSessions,
              showNotice,
              markHidden,
              dismissBulk,
            }),
          }, BulkDialog));
        } catch (error) {
          console.warn('chat-delete: bulk delete is unavailable in this build:', error);
        }
      },
    };
  },
});
