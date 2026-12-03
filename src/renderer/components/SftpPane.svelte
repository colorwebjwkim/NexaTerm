<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { fileSelection } from '../fileSelection'
  import {
    files,
    size,
    type FileEntry,
    type Listing,
    type LocalRoot,
  } from '../files'
  let {
    connectionId,
    changed,
    revision = 0,
    protocol = 'sftp',
  }: {
    connectionId: string
    changed: () => void
    revision?: number
    protocol?: 'sftp' | 'ftp'
  } = $props()
  const protocolLabel = $derived(protocol.toUpperCase())
  const sides = ['local', 'remote'] as const
  const columns = [
    { key: 'name', label: '이름', minWidth: 70 },
    { key: 'size', label: '크기', minWidth: 52 },
    { key: 'modified', label: '수정일', minWidth: 60 },
  ] as const
  type Side = (typeof sides)[number]
  type Column = (typeof columns)[number]
  type DeleteOperation = {
    side: Side
    action: 'delete'
    names: string[]
    directory: string
    rootToken: string
  }
  type ItemOperation = {
    side: Side
    action: 'mkdir' | 'rename' | 'chmod'
    name: string
  }
  type Sort = { key: Column['key']; direction: 'ascending' | 'descending' }
  const checkWidth = 32
  const nameOrder = new Intl.Collator('ko-KR', {
    numeric: true,
    sensitivity: 'base',
  })
  let sortBy = $state<Record<Side, Sort | null>>({ local: null, remote: null })
  let widths = $state({
    local: { name: 0, size: 76, modified: 158 },
    remote: { name: 0, size: 76, modified: 158 },
  })
  let columnDrag: { pointerId: number; x: number; width: number } | null = null

  function toggleSort(side: Side, key: Column['key']) {
    const current = sortBy[side]
    sortBy[side] = {
      key,
      direction:
        current?.key === key && current.direction === 'ascending'
          ? 'descending'
          : 'ascending',
    }
  }

  function visibleFiles(
    entries: FileEntry[],
    showHidden: boolean,
    sort: Sort | null,
  ) {
    const visible = entries.filter(
      (entry) => showHidden || !entry.name.startsWith('.'),
    )
    if (!sort) return visible
    const { key, direction } = sort
    const order = direction === 'ascending' ? 1 : -1
    return visible.sort((left, right) => {
      if (left.directory !== right.directory) return left.directory ? -1 : 1
      if (key === 'name')
        return order * nameOrder.compare(left.name, right.name)
      if (
        key === 'modified' &&
        Boolean(left.modified) !== Boolean(right.modified)
      )
        return left.modified ? -1 : 1
      return (
        order * (left[key] - right[key]) ||
        nameOrder.compare(left.name, right.name)
      )
    })
  }

  function headerWidth(event: Event) {
    const handle = event.currentTarget as HTMLButtonElement
    return handle.closest('th')!.getBoundingClientRect().width
  }

  function startColumnResize(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    const handle = event.currentTarget as HTMLButtonElement
    handle.setPointerCapture(event.pointerId)
    columnDrag = {
      pointerId: event.pointerId,
      x: event.clientX,
      width: headerWidth(event),
    }
  }

  function setColumnWidth(side: Side, column: Column, width: number) {
    widths[side][column.key] = Math.max(column.minWidth, Math.round(width))
  }

  function moveColumnResize(event: PointerEvent, side: Side, column: Column) {
    if (columnDrag?.pointerId !== event.pointerId) return
    setColumnWidth(
      side,
      column,
      columnDrag.width + event.clientX - columnDrag.x,
    )
  }

  function keyColumnResize(event: KeyboardEvent, side: Side, column: Column) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setColumnWidth(
      side,
      column,
      headerWidth(event) + (event.key === 'ArrowLeft' ? -10 : 10),
    )
  }

  let root = $state<LocalRoot | null>(null),
    local = $state<Listing>({ path: '', entries: [] }),
    remote = $state<Listing>({ path: '.', entries: [] })
  // Format only the label; file operations retain the granted canonical path.
  let rootLabel = $derived(
    (root?.path ?? '')
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\\?\\(?=[a-z]:\\)/i, ''),
  )
  let localPath = $state(''),
    remotePath = $state('.'),
    localSelected = $state<string[]>([]),
    remoteSelected = $state<string[]>([])
  let busy = $state(false),
    error = $state(''),
    showHidden = $state(false),
    collision = $state('ask')
  const fileLists: Partial<Record<Side, HTMLDivElement>> = {}
  let dropPreview = $state<{ side: Side; count: number } | null>(null)
  let operation = $state<ItemOperation | DeleteOperation | null>(null),
    newName = $state(''),
    mode = $state('644'),
    confirmed = $state(false)
  async function act(task: () => Promise<void>) {
    if (busy) return
    busy = true
    error = ''
    try {
      await task()
    } catch (e) {
      error = String(e)
    } finally {
      busy = false
    }
  }
  let lastRevision = -1
  $effect(() => {
    if (revision !== lastRevision) {
      lastRevision = revision
      untrack(() => {
        if (root && !busy) void act(() => refresh(true))
      })
    }
  })
  async function refresh(preserve = false) {
    const localSelection = localSelected,
      remoteSelection = remoteSelected
    const result = await files.remote(connectionId, remotePath || '.')
    remote = result
    remotePath = result.path
    remoteSelected = preserve
      ? remoteSelection.filter((name) =>
          result.entries.some((entry) => entry.name === name),
        )
      : []
    if (root) {
      local = await files.local(root.token, localPath)
      localPath = local.path
      localSelected = preserve
        ? localSelection.filter((name) =>
            local.entries.some((entry) => entry.name === name),
          )
        : []
    }
  }
  async function choose() {
    await act(async () => {
      const selected = await files.chooseRoot()
      if (selected) {
        root = selected
        localPath = ''
        local = await files.local(root.token, '')
        localSelected = []
      }
    })
  }
  async function navigate(side: string, entry?: FileEntry, up = false) {
    await act(async () => {
      if (side === 'local' && root) {
        const target = up
          ? local.path.split('/').slice(0, -1).join('/')
          : entry
            ? [local.path, entry.name].filter(Boolean).join('/')
            : localPath
        local = await files.local(root.token, target, true)
        localPath = local.path
        localSelected = []
      } else if (side === 'remote') {
        const target = up
          ? remote.path.split('/').slice(0, -1).join('/') || '/'
          : entry
            ? `${remote.path.replace(/\/$/, '')}/${entry.name}`
            : remotePath
        remote = await files.remote(connectionId, target)
        remotePath = remote.path
        remoteSelected = []
      }
    })
  }
  async function transfer(side: Side, names: string[]) {
    await act(async () => {
      if (!root) throw new Error('로컬 폴더를 먼저 선택하세요')
      await files.enqueue({
        connectionId,
        direction: side === 'local' ? 'upload' : 'download',
        localRoot: root.token,
        localDir: local.path,
        remoteDir: remote.path,
        names,
        collision,
      })
      changed()
    })
  }

  function showDropTarget(event: PointerEvent, side: Side, count: number) {
    const hit = document.elementFromPoint(event.clientX, event.clientY)
    const allowed =
      !busy && !operation && root && fileLists[side]?.contains(hit)
    if (allowed) {
      if (dropPreview?.side !== side || dropPreview.count !== count)
        dropPreview = { side, count }
      return true
    }
    if (dropPreview?.side === side) dropPreview = null
    return false
  }
  function openOperation(
    side: Side,
    action: ItemOperation['action'],
    name = '',
  ) {
    operation = { side, action, name }
    newName = action === 'rename' ? name : ''
    mode = '644'
    confirmed = false
    error = ''
  }

  function confirmDeletion(side: Side, names: string[]) {
    if (busy || operation || !names.length) return
    operation = {
      side,
      action: 'delete',
      names: [...names],
      directory: side === 'local' ? local.path : remote.path,
      rootToken: root?.token ?? '',
    }
    confirmed = false
    error = ''
  }

  function openFileDialog(node: HTMLDialogElement) {
    node.showModal()
    return { destroy: () => node.close() }
  }

  function cancelFileDialog(event: Event) {
    event.preventDefault()
    if (!busy) operation = null
  }

  async function deleteItems({
    side,
    names,
    directory,
    rootToken,
  }: DeleteOperation) {
    if (!confirmed) return
    const listing = side === 'local' ? local : remote
    if (
      listing.path !== directory ||
      (side === 'local' && root?.token !== rootToken)
    ) {
      operation = null
      throw new Error('폴더가 바뀌었습니다. 삭제할 항목을 다시 선택하세요.')
    }
    let deletedCount = 0
    try {
      for (const name of names) {
        try {
          await files.operation(
            connectionId,
            side,
            rootToken,
            directory,
            name,
            'delete',
            '',
            null,
            true,
          )
          deletedCount++
        } catch (reason) {
          throw new Error(
            `${names.length}개 중 ${deletedCount}개 삭제. ${name}에서 중단 (${String(reason)})`,
            { cause: reason },
          )
        }
      }
    } finally {
      operation = null
      const deleted = new Set(names.slice(0, deletedCount))
      listing.entries = listing.entries.filter(
        (entry) => !deleted.has(entry.name),
      )
      if (side === 'local')
        localSelected = localSelected.filter((name) => !deleted.has(name))
      else remoteSelected = remoteSelected.filter((name) => !deleted.has(name))
    }
    await refresh(true)
  }

  async function applyOperation() {
    await act(async () => {
      if (!operation) return
      if (operation.side === 'local' && !root)
        throw new Error('로컬 폴더를 선택하세요')
      if (operation.action === 'delete') return deleteItems(operation)
      if (operation.action === 'chmod' && !/^[0-7]{3}$/.test(mode))
        throw new Error('권한을 000~777로 입력하세요')
      await files.operation(
        connectionId,
        operation.side,
        root?.token || '',
        operation.side === 'local' ? local.path : remote.path,
        operation.action === 'mkdir' ? newName : operation.name,
        operation.action,
        newName,
        operation.action === 'chmod' ? parseInt(mode, 8) : null,
        confirmed,
      )
      operation = null
      await refresh()
    })
  }
  onMount(() => {
    void act(async () => {
      try {
        const location = await files.openLocal()
        root = location.root
        local = location.listing
        localPath = local.path
      } catch (e) {
        error = String(e)
      }
      await refresh()
    })
  })
</script>

<section class="sftp-pane" aria-label={`${protocolLabel} 파일 관리자`}>
  <div class="sftp-heading">
    <strong>{protocolLabel} 파일 관리자</strong><label class="inline"
      ><input type="checkbox" bind:checked={showHidden} />숨김 파일</label
    ><label class="inline"
      >동일 이름<select bind:value={collision}
        ><option value="ask">매번 묻기</option><option value="skip"
          >건너뛰기</option
        ><option value="rename">이름 변경</option><option value="overwrite"
          >덮어쓰기</option
        ></select
      ></label
    ><button disabled={busy} onclick={() => act(refresh)}>새로고침</button
    ><button
      disabled={busy}
      onclick={() =>
        act(async () => {
          await files.reset(connectionId)
          await refresh()
        })}>{protocolLabel} 재연결</button
    >
  </div>
  <div class="dual-pane">
    {#each sides as side (side)}
      {@const otherSide = side === 'local' ? 'remote' : 'local'}
      {@const columnWidths = widths[side]}
      {@const tableWidth =
        checkWidth +
        (columnWidths.name || columns[0].minWidth) +
        columnWidths.size +
        columnWidths.modified}
      {@const listing = side === 'local' ? local : remote}
      {@const selected = side === 'local' ? localSelected : remoteSelected}
      {@const sort = sortBy[side]}
      {@const visibleEntries = visibleFiles(listing.entries, showHidden, sort)}
      <section
        class="file-pane"
        aria-label={side === 'local' ? '로컬 파일' : '원격 파일'}
      >
        <div class="pane-title">
          <strong>{side === 'local' ? '로컬' : '원격'}</strong
          >{#if side === 'local'}<span
              class="root-label"
              title={side === 'local' ? rootLabel : undefined}
              >{rootLabel || '폴더를 선택하세요'}</span
            ><button disabled={busy} onclick={choose}>폴더 선택</button>{/if}
        </div>
        <form
          class="path-row"
          onsubmit={(e) => {
            e.preventDefault()
            void navigate(side)
          }}
        >
          <button
            type="button"
            aria-label={`${side} 상위 폴더`}
            disabled={busy || (side === 'local' && !root)}
            onclick={() => navigate(side, undefined, true)}>↑</button
          ><input
            aria-label={side === 'local' ? '로컬 상대 경로' : '원격 경로'}
            disabled={busy || (side === 'local' && !root)}
            value={side === 'local' ? localPath : remotePath}
            oninput={(e) => {
              if (side === 'local') localPath = e.currentTarget.value
              else remotePath = e.currentTarget.value
            }}
          /><button disabled={busy || (side === 'local' && !root)}>이동</button>
        </form>
        <div class="file-actions">
          <button
            disabled={busy || (side === 'local' && !root)}
            onclick={() => openOperation(side, 'mkdir')}>새 폴더</button
          ><button
            disabled={busy || selected.length !== 1}
            onclick={() => openOperation(side, 'rename', selected[0])}
            >이름 변경</button
          ><button
            disabled={busy || !selected.length}
            onclick={() => confirmDeletion(side, selected)}>삭제</button
          >{#if side === 'remote' && protocol === 'sftp'}<button
              disabled={busy || selected.length !== 1}
              onclick={() => openOperation(side, 'chmod', selected[0])}
              >권한</button
            >{/if}<span></span><button
            class="primary"
            disabled={busy || !root || selected.length === 0}
            onclick={() => transfer(side, selected)}
            >{side === 'local' ? '업로드 →' : '← 다운로드'} ({selected.length})</button
          >
        </div>
        <div
          class="file-table"
          class:drop-target={dropPreview?.side === side}
          bind:this={fileLists[side]}
          use:fileSelection={{
            names: visibleEntries
              .filter((entry) => !entry.blocked)
              .map((entry) => entry.name),
            selected,
            path: listing.path,
            open: (name) => {
              const entry = listing.entries.find((entry) => entry.name === name)
              if (entry?.directory && !entry.blocked) void navigate(side, entry)
            },
            up: () => {
              void navigate(side, undefined, true)
            },
            remove: () => confirmDeletion(side, selected),
            transfer: {
              over: (event, count) => showDropTarget(event, otherSide, count),
              clear: () => (dropPreview = null),
              drop: (names) => void transfer(side, names),
            },
            change: (names) => {
              if (side === 'local') localSelected = names
              else remoteSelected = names
            },
          }}
        >
          <table
            role="grid"
            tabindex="0"
            aria-label={side === 'local' ? '로컬 파일 목록' : '원격 파일 목록'}
            aria-multiselectable="true"
            style:width={columnWidths.name ? `${tableWidth}px` : '100%'}
            style:min-width={`${tableWidth}px`}
          >
            <colgroup>
              <col style:width={`${checkWidth}px`} />
              {#each columns as column (column.key)}
                <col
                  style:width={columnWidths[column.key]
                    ? `${columnWidths[column.key]}px`
                    : undefined}
                />
              {/each}
            </colgroup>
            <thead
              ><tr
                ><th
                  ><input
                    type="checkbox"
                    aria-label={`${side} 전체 선택`}
                    checked={listing.entries.filter(
                      (e) =>
                        !e.blocked && (showHidden || !e.name.startsWith('.')),
                    ).length > 0 &&
                      listing.entries
                        .filter(
                          (e) =>
                            !e.blocked &&
                            (showHidden || !e.name.startsWith('.')),
                        )
                        .every((e) => selected.includes(e.name))}
                    onchange={(e) => {
                      const names = e.currentTarget.checked
                        ? listing.entries
                            .filter(
                              (e) =>
                                !e.blocked &&
                                (showHidden || !e.name.startsWith('.')),
                            )
                            .map((e) => e.name)
                        : []
                      if (side === 'local') localSelected = names
                      else remoteSelected = names
                    }}
                  /></th
                >
                {#each columns as column (column.key)}
                  <th
                    scope="col"
                    class="file-column"
                    aria-sort={sort?.key === column.key
                      ? sort.direction
                      : undefined}
                  >
                    <button
                      type="button"
                      class="column-sort"
                      onclick={() => toggleSort(side, column.key)}
                    >
                      {column.label}
                      {#if sort?.key === column.key}
                        <span aria-hidden="true"
                          >{sort.direction === 'ascending' ? '▲' : '▼'}</span
                        >
                      {/if}
                    </button>
                    <button
                      type="button"
                      class="column-handle"
                      aria-label={`${column.label} 열 너비 조절`}
                      title="드래그 또는 좌우 방향키로 너비 조절"
                      onpointerdown={startColumnResize}
                      onpointermove={(event) =>
                        moveColumnResize(event, side, column)}
                      onlostpointercapture={() => (columnDrag = null)}
                      onkeydown={(event) =>
                        keyColumnResize(event, side, column)}
                    ></button>
                  </th>
                {/each}
              </tr></thead
            ><tbody
              >{#each visibleEntries as entry (entry.name)}<tr
                  class:blocked={entry.blocked}
                  class:selected={selected.includes(entry.name)}
                  aria-selected={selected.includes(entry.name)}
                  data-file-name={entry.name}
                  ondblclick={(event) => {
                    if (
                      entry.directory &&
                      !entry.blocked &&
                      !(event.target instanceof HTMLInputElement)
                    )
                      void navigate(side, entry)
                  }}
                  ><td
                    ><input
                      type="checkbox"
                      tabindex="-1"
                      aria-label={`${side} ${entry.name} 선택`}
                      disabled={entry.blocked}
                      checked={selected.includes(entry.name)}
                    /></td
                  ><td
                    ><button
                      class="file-name"
                      tabindex="-1"
                      disabled={entry.blocked}
                      onclick={(event) => {
                        if (
                          event.detail === 0 &&
                          entry.directory &&
                          !entry.blocked
                        )
                          void navigate(side, entry)
                      }}
                      title={entry.blocked
                        ? '링크/특수 파일 또는 지원하지 않는 파일명'
                        : entry.name}
                      >{entry.blocked ? '⊘' : entry.directory ? '▸' : '·'}
                      {entry.name}</button
                    ></td
                  ><td>{entry.directory ? '폴더' : size(entry.size)}</td><td
                    >{entry.modified
                      ? new Date(entry.modified * 1000).toLocaleString('ko-KR')
                      : '—'}</td
                  ></tr
                >{/each}</tbody
            >
          </table>
          {#if !visibleEntries.length}<p class="empty">
              {busy
                ? '불러오는 중…'
                : side === 'local' && !root
                  ? '로컬 폴더를 선택하세요.'
                  : listing.entries.length
                    ? '표시할 파일이 없습니다. 숨김 파일 표시를 확인하세요.'
                    : '파일이 없습니다.'}
            </p>{/if}
        </div>
        {#if dropPreview?.side === side}
          <div class="drop-preview">
            {dropPreview.count}개 {side === 'remote' ? '업로드' : '다운로드'}
          </div>
        {/if}
      </section>
    {/each}
  </div>
  {#if error && !operation}<p class="error" role="alert">{error}</p>{/if}
  {#if operation}<dialog
      class="modal file-confirm"
      use:openFileDialog
      oncancel={cancelFileDialog}
      aria-label="파일 작업 확인"
    >
      <h3>
        {operation.side === 'local' ? '로컬' : '원격'}
        {operation.action === 'mkdir'
          ? '폴더 생성'
          : operation.action === 'rename'
            ? '이름 변경'
            : operation.action === 'chmod'
              ? '권한 변경'
              : '삭제'}
      </h3>
      {#if operation.action === 'delete'}
        <p class="delete-count">선택한 항목 {operation.names.length}개</p>
        <ul class="delete-items">
          {#each operation.names as name (name)}<li>{name}</li>{/each}
        </ul>
      {:else if operation.name}<p>{operation.name}</p>{/if}
      {#if operation.action === 'mkdir' || operation.action === 'rename'}<label
          >이름<input bind:value={newName} /></label
        >{:else if operation.action === 'chmod'}<label
          >권한 (000~777)<input bind:value={mode} maxlength="3" /></label
        >{:else}<label class="checkbox"
          ><input type="checkbox" bind:checked={confirmed} />선택한 파일과 빈
          폴더를 삭제합니다.</label
        >{/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="modal-actions">
        <button disabled={busy} onclick={() => (operation = null)}>취소</button
        ><button
          class="primary"
          disabled={busy || (operation.action === 'delete' && !confirmed)}
          onclick={applyOperation}>확인 후 적용</button
        >
      </div>
    </dialog>{/if}
</section>

<style>
  .sftp-pane {
    position: relative;
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    overflow: auto;
    overscroll-behavior: contain;
    border-top: 1px solid var(--line);
    background: var(--panel);
    font-size: 12px;
  }
  .sftp-heading,
  .pane-title,
  .path-row,
  .file-actions {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 8px 10px;
    flex-shrink: 0;
  }
  .sftp-heading {
    flex-wrap: wrap;
    border-bottom: 1px solid var(--line);
  }
  .sftp-heading strong {
    margin-right: auto;
  }
  .sftp-pane button {
    font-size: 11px;
    padding: 5px 8px;
  }
  .inline {
    display: flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  .inline input {
    width: 13px;
  }
  .inline select {
    padding: 4px;
    width: 100px;
    font-size: 11px;
  }
  .dual-pane {
    display: grid;
    grid-template-columns: 1fr 1fr;
    flex: 1;
    min-height: 0;
  }
  .file-pane {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  .file-pane:first-child {
    border-right: 1px solid var(--line);
  }
  .root-label {
    font-size: 10px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }
  .path-row {
    padding-top: 0;
  }
  .path-row input {
    padding: 5px;
    font-size: 11px;
    width: auto;
    flex: 1;
  }
  .path-row button {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .file-actions {
    border-top: 1px solid var(--line);
    flex-wrap: wrap;
  }
  .file-actions span {
    flex: 1;
  }
  .file-table {
    position: relative;
    overflow: auto;
    overscroll-behavior: contain;
    flex: 1;
    min-height: 0;
  }
  .file-table.drop-target {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .drop-preview {
    position: absolute;
    right: 16px;
    bottom: 12px;
    padding: 6px 10px;
    border-radius: 6px;
    background: var(--accent);
    color: var(--accent-ink);
    pointer-events: none;
  }
  table {
    border-collapse: collapse;
    table-layout: fixed;
    text-align: left;
    font-size: 11px;
    white-space: nowrap;
  }
  th {
    position: sticky;
    top: 0;
    background: var(--bg);
    padding: 6px;
    color: var(--muted);
    font-weight: 400;
  }
  th.file-column {
    padding: 0 10px 0 0;
  }
  .sftp-pane .column-sort {
    display: flex;
    align-items: center;
    gap: 4px;
    width: 100%;
    padding: 6px;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: inherit;
    white-space: nowrap;
  }
  .column-sort:focus-visible,
  .column-handle:focus-visible {
    outline-offset: -2px;
  }
  .column-sort span {
    font-size: 8px;
  }
  .sftp-pane .column-handle {
    position: absolute;
    inset: 0 0 0 auto;
    width: 10px;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    cursor: col-resize;
    touch-action: none;
  }
  .column-handle::after {
    content: '';
    position: absolute;
    inset: 5px 1px 5px auto;
    width: 1px;
    background: var(--line);
  }
  .column-handle:is(:hover, :active, :focus-visible)::after {
    background: var(--accent);
  }
  td {
    border-bottom: 1px solid var(--line);
    padding: 4px 6px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  td input,
  th input {
    width: 13px;
  }
  .file-name {
    border: 0;
    background: transparent;
    padding: 1px !important;
    text-align: left;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  tr.selected td {
    background: color-mix(in srgb, var(--accent) 22%, var(--panel));
  }
  .file-table:focus-within :global(tr.focused) {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }
  table:focus {
    outline: none;
  }
  tbody tr:not(.blocked) {
    cursor: default;
  }
  .file-table :global(.file-selection-box) {
    position: absolute;
    pointer-events: none;
    z-index: 2;
    border: 1px solid var(--accent);
    background: color-mix(in srgb, var(--accent) 15%, transparent);
  }
  .blocked {
    opacity: 0.5;
  }
  .empty {
    color: var(--muted);
    padding: 10px;
    overflow-wrap: anywhere;
    white-space: normal;
  }
  .error {
    margin: 5px 10px;
  }
  .file-confirm {
    width: min(520px, calc(100% - 40px));
    color: var(--text);
  }
  .file-confirm[open] {
    display: flex;
    flex-direction: column;
  }
  .file-confirm::backdrop {
    background: #030a16b8;
  }
  .file-confirm h3 {
    margin: 0 0 12px;
  }
  .delete-count {
    margin: 0 0 8px;
  }
  .delete-items {
    min-height: 0;
    max-height: min(220px, 38vh);
    margin: 0;
    overflow: auto;
    overscroll-behavior: contain;
    overflow-wrap: anywhere;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--bg);
    padding: 8px 12px 8px 26px;
    line-height: 1.6;
  }
  .file-confirm .modal-actions {
    flex-shrink: 0;
  }
</style>
