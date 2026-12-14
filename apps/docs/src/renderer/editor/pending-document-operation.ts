import type { Editor } from '@tiptap/core'
import type { SelectionBookmark, Transaction } from '@tiptap/pm/state'

/** Tie an async operation to the current document, not to ordinary edits. */
export function pendingDocumentOperation(editor: Editor) {
  // setContent marks its transaction even with emitUpdate:false. Unlike doc
  // object identity this boundary does not invalidate ordinary typing/selection.
  // All open/new/reload/save-rebase paths use setContent (including phased loads).
  let replaced = false
  const onTransaction = ({
    transaction,
  }: {
    transaction: import('@tiptap/pm/state').Transaction
  }) => {
    if (transaction.getMeta('preventUpdate') !== undefined) replaced = true
  }
  const current = () => !replaced && !editor.isDestroyed && editor.isEditable
  editor.on('transaction', onTransaction)
  return { current, dispose: () => editor.off('transaction', onTransaction) }
}

/** Follow the insertion point through edits while media loads, and keep the user's later caret. */
export function pendingDocumentInsertion(editor: Editor) {
  const operation = pendingDocumentOperation(editor)
  let insertion = editor.state.selection.getBookmark()
  let later: SelectionBookmark | undefined
  const mapSelections = ({ transaction, appendedTransactions = [] }: {
    transaction: Transaction
    appendedTransactions?: Transaction[]
  }) => {
    for (const tr of [transaction, ...appendedTransactions]) {
      insertion = insertion.map(tr.mapping)
      later = later?.map(tr.mapping)
    }
  }
  editor.on('transaction', mapSelections)
  return {
    current: operation.current,
    atSelection(apply: () => boolean): boolean {
      if (!operation.current()) return false
      const target = insertion.resolve(editor.state.doc)
      if (!target.eq(editor.state.selection)) {
        later = editor.state.selection.getBookmark()
        editor.view.dispatch(editor.state.tr.setSelection(target))
      }
      try {
        return apply()
      } finally {
        if (operation.current()) {
          insertion = editor.state.selection.getBookmark()
          if (later) editor.view.dispatch(editor.state.tr.setSelection(later.resolve(editor.state.doc)))
        }
        later = undefined
      }
    },
    dispose() {
      editor.off('transaction', mapSelections)
      operation.dispose()
    },
  }
}
