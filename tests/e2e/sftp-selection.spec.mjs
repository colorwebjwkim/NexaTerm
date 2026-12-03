import { test, expect } from '@playwright/test'
import { createServer } from 'vite'

test.use({ launchOptions: { channel: 'chrome' }, actionTimeout: 5000 })
test.setTimeout(60000)

let server
test.beforeAll(async () => {
  server = await createServer({
    server: { port: 0, strictPort: false },
    plugins: [
      {
        name: 'selection-fixture',
        resolveId(id) {
          if (id === '/selection-entry.js') return id
        },
        load(id) {
          if (id === '/selection-entry.js')
            return `
        import { mount } from 'svelte'
        import SftpPane from '/components/SftpPane.svelte'
        import '/styles/app.css'
        const params = new URLSearchParams(location.search)
        const entries = [
          {name:'folder', directory:true},
          {name:'a.txt', size:30, modified:200}, {name:'blocked', blocked:true},
          {name:'b.txt', size:7}, {name:'c.txt', size:20, modified:100000}, {name:'.hidden'},
          ...Array.from({length:Number(params.get('extra') || 40)},(_,i)=>({name:'more-'+i+'.txt'}))
        ].map(e=>({directory:false,blocked:false,size:100,modified:0,mode:null,...e}))
        const listings = { local: [...entries], remote: [...entries] }
        window.deleteCalls = []
        window.transferCalls = []
        window.__TAURI_INTERNALS__ = { invoke: async (command,args) => {
          if(command==='open_local_location') return {
            root:{token:'test',path:'C:/test'}, listing:{path:'',entries}}
          if(command==='remote_list' || command==='local_list') {
            const side = command === 'remote_list' ? 'remote' : 'local'
            return {path:args.path,entries: args.path.endsWith('folder') ? [] : listings[side]}
          }
          if(command==='file_operation' && args.operation==='delete') {
            window.deleteCalls.push(args)
            if(!args.confirmed) throw '삭제 확인이 필요합니다'
            if(args.side === 'remote' && args.name === 'b.txt') throw '삭제 권한이 없습니다'
            listings[args.side] = listings[args.side].filter(entry => entry.name !== args.name)
          }
          if(command==='enqueue_transfer') window.transferCalls.push(args.spec)
          return null
        }}
        const protocol = params.get('protocol') || 'sftp'
        mount(SftpPane,{target:document.body,props:{connectionId:'test',protocol,changed:()=>{}}})
`
        },
        configureServer(vite) {
          vite.middlewares.use('/selection-test', (_req, res) => {
            res.setHeader('Content-Type', 'text/html')
            res.end(
              '<!doctype html><html><body style="height:500px;margin:0"><script type="module" src="/selection-entry.js"></script></body></html>',
            )
          })
        },
      },
    ],
  })
  await server.listen()
})
test.afterAll(async () => {
  await server?.close()
})

test('remote delete confirmation stays compact with 250 selected items', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1320, height: 860 })
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/selection-test?extra=246`,
  )
  const remote = page.getByRole('region', { name: '원격 파일', exact: true })
  await remote.getByRole('checkbox', { name: 'remote 전체 선택' }).check()
  await remote.getByRole('button', { name: '삭제', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '파일 작업 확인' })
  const list = dialog.getByRole('list')
  const apply = dialog.getByRole('button', { name: '확인 후 적용' })
  await expect(dialog.getByText('선택한 항목 250개')).toBeVisible()
  await expect(list.getByRole('listitem')).toHaveCount(250)
  await expect(apply).toBeDisabled()

  for (const viewport of [
    { width: 1320, height: 860 },
    { width: 560, height: 360 },
  ]) {
    await page.setViewportSize(viewport)
    const box = await dialog.boundingBox()
    expect(box.width).toBeLessThanOrEqual(520)
    expect(box.height).toBeLessThan(Math.min(430, viewport.height))
    expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(2)
    expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThan(
      2,
    )
    await expect(apply).toBeInViewport({ ratio: 1 })
  }
  await list.getByRole('listitem').last().scrollIntoViewIfNeeded()
  expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(await page.evaluate(() => window.deleteCalls)).toEqual([])
})

for (const protocol of ['ftp', 'sftp']) {
  test(`${protocol.toUpperCase()} transfers rows dropped onto the opposite list`, async ({
    page,
  }) => {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/selection-test?protocol=${protocol}`,
    )
    const local = page.getByRole('region', { name: '로컬 파일', exact: true })
    const remote = page.getByRole('region', { name: '원격 파일', exact: true })
    const row = (pane, name) => pane.locator(`tr[data-file-name="${name}"]`)
    const calls = () => page.evaluate(() => window.transferCalls)
    const moveTo = async (locator) => {
      const { x, y, width, height } = await locator.boundingBox()
      await page.mouse.move(x + width / 2, y + height / 2, { steps: 10 })
    }
    const dragTo = async (source, destination) => {
      await moveTo(source)
      await page.mouse.down()
      await moveTo(destination)
    }

    await page.getByLabel('동일 이름').selectOption('rename')
    await remote.getByRole('textbox').fill('/incoming')
    await remote.getByRole('button', { name: '이동', exact: true }).click()
    await row(local, 'folder').click()
    await row(local, 'a.txt').click({ modifiers: ['Control'] })
    await dragTo(row(local, 'a.txt'), row(remote, 'b.txt'))
    await expect(remote.getByText('2개 업로드', { exact: true })).toBeVisible()
    expect(await calls()).toEqual([])
    await page.keyboard.press('Escape')
    await page.mouse.up()
    expect(await calls()).toEqual([])
    await expect(local.locator('tr.selected')).toHaveCount(2)

    await dragTo(row(local, 'a.txt'), row(remote, 'b.txt'))
    await expect(remote.locator('.drop-target')).toBeVisible()
    await moveTo(row(local, 'a.txt'))
    await page.mouse.up()
    expect(await calls()).toEqual([])
    await expect(remote.locator('.drop-target')).toHaveCount(0)

    await dragTo(row(local, 'a.txt'), row(remote, 'b.txt'))
    await page.mouse.up()
    await expect.poll(calls).toEqual([
      {
        connectionId: 'test',
        direction: 'upload',
        localRoot: 'test',
        localDir: '',
        remoteDir: '/incoming',
        names: ['folder', 'a.txt'],
        collision: 'rename',
      },
    ])
    await expect(local.locator('tr.selected')).toHaveCount(2)

    await page.keyboard.down('Control')
    await dragTo(row(remote, 'a.txt'), row(local, 'c.txt'))
    await expect(local.locator('.drop-target')).toHaveCount(0)
    await page.mouse.up()
    await page.keyboard.up('Control')
    expect(await calls()).toHaveLength(1)
    await remote.getByRole('grid').press('Escape')

    await dragTo(row(remote, 'c.txt'), row(local, 'a.txt'))
    await expect(local.getByText('1개 다운로드', { exact: true })).toBeVisible()
    await page.mouse.up()
    await expect.poll(calls).toHaveLength(2)
    expect((await calls())[1]).toEqual({
      connectionId: 'test',
      direction: 'download',
      localRoot: 'test',
      localDir: '',
      remoteDir: '/incoming',
      names: ['c.txt'],
      collision: 'rename',
    })
    await expect(local.locator('.drop-target')).toHaveCount(0)
  })

  test(`${protocol.toUpperCase()} deletes a drag selection with confirmation and reports partial failure`, async ({
    page,
  }) => {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/selection-test?protocol=${protocol}`,
    )
    const dialog = page.getByRole('dialog', { name: '파일 작업 확인' })
    const apply = dialog.getByRole('button', { name: '확인 후 적용' })
    const calls = () =>
      page.evaluate(() =>
        window.deleteCalls.map(({ side, name, confirmed }) => [
          side,
          name,
          confirmed,
        ]),
      )

    for (const side of ['local', 'remote']) {
      const pane = page.getByRole('region', {
        name: side === 'local' ? '로컬 파일' : '원격 파일',
        exact: true,
      })
      const row = (name) => pane.locator(`tr[data-file-name="${name}"]`)
      const remove = pane.getByRole('button', { name: '삭제', exact: true })
      const grid = pane.getByRole('grid')
      await expect(remove).toBeDisabled()
      await expect(row('a.txt')).toBeVisible()
      await grid.press('Delete')
      await expect(dialog).toBeHidden()
      const first = await row('a.txt').boundingBox()
      const last = await row('c.txt').boundingBox()
      await page.mouse.move(first.x + first.width - 20, first.y + 2)
      await page.mouse.down()
      await page.mouse.move(
        last.x + last.width - 50,
        last.y + last.height - 2,
        { steps: 8 },
      )
      await page.mouse.up()
      await expect(pane.locator('tr.selected')).toHaveCount(3)
      await expect(grid).toBeFocused()
      await page.keyboard.press('Delete')
      await expect(dialog.getByRole('listitem')).toHaveText([
        'a.txt',
        'b.txt',
        'c.txt',
      ])
      await expect(apply).toBeDisabled()
      if (side === 'local') {
        await page.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
        expect(await calls()).toEqual([])
        const path = pane.getByRole('textbox')
        await path.fill('test')
        await path.press('Home')
        await page.keyboard.press('Delete')
        await expect(path).toHaveValue('est')
        await expect(dialog).toBeHidden()
        await path.fill('')
        await remove.click()
      }
      await dialog.getByRole('checkbox').check()
      await apply.click()
      await expect(dialog).toBeHidden()
      await expect(row('a.txt')).toHaveCount(0)
      await expect(row('blocked')).toHaveCount(1)
      if (side === 'local') {
        await expect(row('b.txt')).toHaveCount(0)
        await expect(row('c.txt')).toHaveCount(0)
        await expect(remove).toBeDisabled()
      } else {
        await expect(page.getByRole('alert')).toContainText(
          '3개 중 1개 삭제. b.txt에서 중단',
        )
        await expect(pane.locator('tr.selected')).toHaveCount(2)
        await expect(remove).toBeEnabled()
      }
    }
    expect(await calls()).toEqual([
      ['local', 'a.txt', true],
      ['local', 'b.txt', true],
      ['local', 'c.txt', true],
      ['remote', 'a.txt', true],
      ['remote', 'b.txt', true],
    ])
  })

  test(`${protocol.toUpperCase()} resizes file columns independently`, async ({
    page,
  }) => {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/selection-test?protocol=${protocol}`,
    )
    const manager = page.getByRole('region', {
      name: `${protocol.toUpperCase()} 파일 관리자`,
    })
    const local = manager.getByRole('region', {
      name: '로컬 파일',
      exact: true,
    })
    const remote = manager.getByRole('region', {
      name: '원격 파일',
      exact: true,
    })
    const width = (pane, index) =>
      pane
        .locator('th')
        .nth(index)
        .evaluate((header) => header.offsetWidth)
    const drag = async (pane, label, delta) => {
      const handle = pane.getByRole('button', { name: `${label} 열 너비 조절` })
      await handle.scrollIntoViewIfNeeded()
      const { x, y, width, height } = await handle.boundingBox()
      await page.mouse.move(x + width / 2, y + height / 2)
      await page.mouse.down()
      await page.mouse.move(x + width / 2 + delta, y + height / 2, { steps: 6 })
      await page.mouse.up()
    }

    await local.getByRole('checkbox', { name: 'local a.txt 선택' }).check()
    const remoteSize = await width(remote, 2)
    const localSize = await width(local, 2)
    await drag(local, '크기', 45)
    expect(await width(local, 2)).toBe(localSize + 45)
    expect(await width(remote, 2)).toBe(remoteSize)

    const localModified = await width(local, 3)
    const remoteModified = await width(remote, 3)
    await drag(remote, '수정일', -35)
    expect(await width(remote, 3)).toBe(remoteModified - 35)
    expect(await width(local, 3)).toBe(localModified)

    const localName = await width(local, 1)
    await drag(local, '이름', 120)
    expect(await width(local, 1)).toBe(localName + 120)
    expect(await width(local, 2)).toBe(localSize + 45)
    expect(
      await local
        .locator('tbody td')
        .nth(1)
        .evaluate((cell) => cell.offsetWidth),
    ).toBe(localName + 120)
    expect(
      await local
        .locator('.file-table')
        .evaluate((list) => list.scrollWidth > list.clientWidth),
    ).toBe(true)
    await expect(
      local.getByRole('checkbox', { name: 'local a.txt 선택' }),
    ).toBeChecked()
    await expect(local.locator('.file-selection-box')).toBeHidden()
    await expect(manager.locator('th[aria-sort]')).toHaveCount(0)

    const remoteName = await width(remote, 1)
    await remote
      .getByRole('button', { name: '이름 열 너비 조절' })
      .press('ArrowLeft')
    expect(await width(remote, 1)).toBe(remoteName - 10)
    await manager.getByRole('button', { name: '새로고침' }).click()
    await expect(
      manager.getByRole('button', { name: '새로고침' }),
    ).toBeEnabled()
    expect(await width(remote, 1)).toBe(remoteName - 10)
  })

  test(`${protocol.toUpperCase()} sorts file columns in both directions`, async ({
    page,
  }) => {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/selection-test?protocol=${protocol}`,
    )
    const manager = page.getByRole('region', {
      name: `${protocol.toUpperCase()} 파일 관리자`,
    })
    const local = manager.getByRole('region', {
      name: '로컬 파일',
      exact: true,
    })
    const remote = manager.getByRole('region', {
      name: '원격 파일',
      exact: true,
    })
    const sample = (pane) =>
      pane.locator(
        'tr[data-file-name="folder"], tr[data-file-name="a.txt"], tr[data-file-name="b.txt"], tr[data-file-name="c.txt"]',
      )
    const expectOrder = (pane, names) =>
      expect
        .poll(() =>
          sample(pane).evaluateAll((rows) =>
            rows.map((row) => row.dataset.fileName),
          ),
        )
        .toEqual(['folder', ...names])

    await local.locator('tr[data-file-name="a.txt"]').click()
    for (const [label, ascending, descending] of [
      ['이름', ['a.txt', 'b.txt', 'c.txt'], ['c.txt', 'b.txt', 'a.txt']],
      ['크기', ['b.txt', 'c.txt', 'a.txt'], ['a.txt', 'c.txt', 'b.txt']],
      ['수정일', ['a.txt', 'c.txt', 'b.txt'], ['c.txt', 'a.txt', 'b.txt']],
    ]) {
      const header = local.getByRole('button', { name: label, exact: true })
      await header.click()
      await expectOrder(local, ascending)
      await expect(local.locator('th[aria-sort="ascending"]')).toContainText(
        label,
      )
      await header.press('Enter')
      await expectOrder(local, descending)
      await expect(local.locator('th[aria-sort="descending"]')).toContainText(
        label,
      )
    }
    await expect(
      local.getByRole('checkbox', { name: 'local a.txt 선택' }),
    ).toBeChecked()
    await expectOrder(remote, ['a.txt', 'b.txt', 'c.txt'])
    await remote.getByRole('button', { name: '크기', exact: true }).click()
    await expectOrder(remote, ['b.txt', 'c.txt', 'a.txt'])
    await expectOrder(local, ['c.txt', 'a.txt', 'b.txt'])
    await manager.getByRole('button', { name: '새로고침' }).click()
    await expect(
      manager.getByRole('button', { name: '새로고침' }),
    ).toBeEnabled()
    await expectOrder(remote, ['b.txt', 'c.txt', 'a.txt'])
    await expectOrder(local, ['c.txt', 'a.txt', 'b.txt'])
  })
}

test('SFTP rows support Explorer selection in both panels', async ({
  page,
}) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/selection-test`,
  )
  for (const side of ['local', 'remote']) {
    const pane = page.getByRole('region', {
      name: side === 'local' ? '로컬 파일' : '원격 파일',
      exact: true,
    })
    const row = (name) =>
      pane.locator('tr').filter({
        has: page.getByRole('checkbox', {
          name: `${side} ${name} 선택`,
          exact: true,
        }),
      })
    const selected = async (names) => {
      await expect(pane.locator('tbody tr.selected')).toHaveCount(names.length)
      for (const name of names)
        await expect(
          page.getByRole('checkbox', {
            name: `${side} ${name} 선택`,
            exact: true,
          }),
        ).toBeChecked()
    }
    await row('a.txt').locator('td').nth(2).click()
    await selected(['a.txt'])
    await row('c.txt').click({ modifiers: ['Control'] })
    await selected(['a.txt', 'c.txt'])
    await row('a.txt').click({ modifiers: ['Control'] })
    await selected(['c.txt'])
    await row('a.txt').click()
    await row('c.txt').click({ modifiers: ['Shift'] })
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await row('b.txt').click({ modifiers: ['Shift'] })
    await selected(['a.txt', 'b.txt'])
    await row('c.txt').click({ modifiers: ['Control', 'Shift'] })
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await row('blocked').click()
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await pane
      .getByRole('checkbox', { name: `${side} b.txt 선택`, exact: true })
      .click()
    await selected(['a.txt', 'c.txt'])
    await pane
      .getByRole('checkbox', { name: `${side} b.txt 선택`, exact: true })
      .click()
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await row('folder').click()
    await selected(['folder'])
    const a = await row('a.txt').boundingBox()
    const c = await row('c.txt').boundingBox()
    await page.mouse.move(a.x + a.width - 20, a.y + 2)
    await page.mouse.down()
    await page.mouse.move(c.x + c.width - 50, c.y + c.height - 2, { steps: 8 })
    await expect(pane.locator('.file-selection-box')).toBeVisible()
    await page.mouse.up()
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await expect(pane.locator('.file-selection-box')).toBeHidden()
    // Ctrl drag toggles the intersected rows relative to the initial selection.
    await page.keyboard.down('Control')
    await page.mouse.move(a.x + a.width - 20, a.y + 2)
    await page.mouse.down()
    await page.mouse.move(c.x + c.width - 50, c.y + c.height - 2, { steps: 8 })
    await page.mouse.up()
    await page.keyboard.up('Control')
    await selected([])
    // Scrolling while dragging must extend selection beyond the visible rows.
    await row('a.txt').click()
    const viewport = pane.locator('.file-table')
    const bounds = await viewport.boundingBox()
    const start = await row('a.txt').boundingBox()
    await page.mouse.move(start.x + start.width - 30, start.y + 2)
    await page.mouse.down()
    await page.mouse.move(
      bounds.x + bounds.width - 50,
      bounds.y + bounds.height + 10,
      { steps: 5 },
    )
    await expect
      .poll(() => viewport.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(40)
    await page.mouse.up()
    await expect(pane.locator('.file-selection-box')).toBeHidden()
    await row('folder').dblclick()
    await expect(pane.locator('tbody tr')).toHaveCount(0)
    // Empty area click clears without altering the opposite panel.
    await pane.getByRole('button', { name: `${side} 상위 폴더` }).click()
    await row('a.txt').click()
    const table = pane.locator('.file-table')
    await table.evaluate((el) => {
      el.style.minHeight = '1800px'
    })
    await table.click({ position: { x: 100, y: 1750 } })
    await selected([])
  }
  expect(errors).toEqual([])
})

test('SFTP keyboard focus and selection follow Explorer conventions', async ({
  page,
}) => {
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/selection-test`,
  )
  for (const side of ['local', 'remote']) {
    const pane = page.getByRole('region', {
      name: side === 'local' ? '로컬 파일' : '원격 파일',
      exact: true,
    })
    const grid = pane.getByRole('grid')
    const selected = async (names) => {
      await expect(pane.locator('tbody tr.selected')).toHaveCount(names.length)
      for (const name of names)
        await expect(
          pane.getByRole('checkbox', {
            name: `${side} ${name} 선택`,
            exact: true,
          }),
        ).toBeChecked()
    }
    const focused = async (name) => {
      await expect(grid).toBeFocused()
      await expect(pane.locator('tr.focused')).toHaveAttribute(
        'data-file-name',
        name,
      )
      const activeId = await grid.getAttribute('aria-activedescendant')
      await expect(pane.locator('tr.focused')).toHaveAttribute('id', activeId)
    }
    await grid.focus()
    await page.keyboard.press('Home')
    await selected(['folder'])
    await page.keyboard.press('ArrowDown')
    await selected(['a.txt'])
    await page.keyboard.press('Shift+ArrowDown')
    await selected(['a.txt', 'b.txt'])
    await focused('b.txt')
    await page.keyboard.press('Shift+ArrowDown')
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await page.keyboard.press('Shift+ArrowUp')
    await selected(['a.txt', 'b.txt'])
    await page.keyboard.press('Control+ArrowDown')
    await focused('c.txt')
    await selected(['a.txt', 'b.txt'])
    await page.keyboard.press('Control+Space')
    await selected(['a.txt', 'b.txt', 'c.txt'])
    await page.keyboard.press('Control+Space')
    await selected(['a.txt', 'b.txt'])
    await page.keyboard.press('Space')
    await selected(['c.txt'])
    await page.keyboard.press('Shift+Home')
    await selected(['folder', 'a.txt', 'b.txt', 'c.txt'])
    await page.keyboard.press('Control+End')
    await focused('more-39.txt')
    await selected(['folder', 'a.txt', 'b.txt', 'c.txt'])
    await expect
      .poll(() => pane.locator('.file-table').evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0)
    await page.keyboard.press('Control+Space')
    await selected(['folder', 'a.txt', 'b.txt', 'c.txt', 'more-39.txt'])
    await page.keyboard.press('Control+Home')
    await page.keyboard.press('Control+Shift+ArrowDown')
    // Ctrl+Space established the last anchor at the end of the list.
    await expect(pane.locator('tbody tr.selected')).toHaveCount(44)
    await page.keyboard.press('Escape')
    await selected([])
    await page.keyboard.press('Control+a')
    await expect(pane.locator('tbody tr.selected')).toHaveCount(44)
    await expect(
      pane.getByRole('checkbox', { name: `${side} blocked 선택`, exact: true }),
    ).not.toBeChecked()
    await page.keyboard.press('Home')
    await page.keyboard.press('PageDown')
    const pageName = await pane
      .locator('tr.focused')
      .getAttribute('data-file-name')
    expect(pageName).not.toBe('folder')
    await selected([pageName])
    await page.keyboard.press('Shift+PageDown')
    expect(await pane.locator('tbody tr.selected').count()).toBeGreaterThan(1)
    await page.keyboard.press('Home')
    await page.keyboard.press('PageDown')
    await page.keyboard.press('PageUp')
    await focused('folder')
    await page.keyboard.press('End')
    await selected(['more-39.txt'])
    // Mouse selection provides the anchor for subsequent keyboard selection.
    await pane.getByRole('button', { name: '· a.txt', exact: true }).click()
    await page.keyboard.press('Shift+ArrowDown')
    await selected(['a.txt', 'b.txt'])
    await page.keyboard.press('b')
    await selected(['b.txt'])
    await page.keyboard.press('Home')
    await page.keyboard.press('Enter')
    await expect(pane.locator('tbody tr')).toHaveCount(0)
    await expect(grid).toBeFocused()
    await page.keyboard.press('Control+a')
    await selected([])
    await page.keyboard.press('ArrowDown')
    await selected([])
    await page.keyboard.press('Alt+ArrowUp')
    await expect(pane.locator('tbody tr')).toHaveCount(45)
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    await expect(pane.locator('tbody tr.selected')).toHaveCount(44)
    await page.keyboard.press('Home')
    await page.keyboard.press('Enter')
    await expect(pane.locator('tbody tr')).toHaveCount(0)
    await page.keyboard.press('Backspace')
    await expect(pane.locator('tbody tr')).toHaveCount(45)
    await page.keyboard.press('Home')
    await page.keyboard.press('Control+ArrowDown')
    await page.keyboard.press('Shift+Space')
    await selected(['folder', 'a.txt'])
    await page.keyboard.press('Escape')
    const path = pane.getByRole('textbox')
    await path.focus()
    await page.keyboard.press('Control+a')
    const selection = await path.evaluate((input) => [
      input.selectionStart,
      input.selectionEnd,
      input.value.length,
    ])
    expect(selection).toEqual([0, selection[2], selection[2]])
    await selected([])
    // Tab leaves the grid rather than walking through every file control.
    await grid.focus()
    await page.keyboard.press('Tab')
    await expect(
      pane.getByRole('checkbox', { name: `${side} 전체 선택`, exact: true }),
    ).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(pane.locator('tbody :focus')).toHaveCount(0)
  }
})
