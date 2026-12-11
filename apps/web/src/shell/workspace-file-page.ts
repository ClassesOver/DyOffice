import type {WorkspaceFileList} from '../../../../packages/web-contracts/src/workspace'

/** Home and Trash consume the same paginated workspace endpoint. */
export function isWorkspaceFilePage(
  page: WorkspaceFileList | null | undefined,
  limit: number,
): page is WorkspaceFileList {
  return !!page && Array.isArray(page.files) && page.files.length <= limit &&
    Number.isSafeInteger(page.total) && page.total >= 0 &&
    Number.isSafeInteger(page.totalAll) && page.totalAll >= page.total
}
