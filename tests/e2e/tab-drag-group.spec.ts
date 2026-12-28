// 侧边栏跨分组拖拽标签：仅允许拖入同工作目录的分组（兼容旧格式路径差异），
// 拖入折叠分组时自动展开，支持插到指定标签前/后；不同工作目录禁止放入，运行中终端不中断
import type { Locator, Page } from '@playwright/test'
import { test, expect } from './helpers/app'
import { freshDir, legacyPathOf } from './helpers/paths'
import { buildStore, readStore } from './helpers/store-fixture'
import { tabRow, waitShellPrompt } from './helpers/ui'

/** 在指定元素上触发一次完整的 HTML5 拖拽（支持按比例指定落点纵向位置） */
async function dragAndDrop(
  page: Page,
  src: Locator,
  dst: Locator,
  ratioY = 0.5
): Promise<{ hoveredGroupDrop: boolean; hoveredTabDrop: boolean }> {
  const srcHandle = await src.elementHandle()
  const dstHandle = await dst.elementHandle()
  if (!srcHandle || !dstHandle) {
    throw new Error('dragAndDrop: 未找到源或目标元素')
  }
  try {
    return await page.evaluate(
      async ([s, d, ry]) => {
        const dt = new DataTransfer()
        const sr = s.getBoundingClientRect()
        const dr = d.getBoundingClientRect()
        const sx = sr.left + sr.width / 2
        const sy = sr.top + sr.height / 2
        const dx = dr.left + dr.width / 2
        const dy = dr.top + dr.height * ry

        s.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: sx, clientY: sy }))
        await new Promise((r) => setTimeout(r, 20))

        d.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: dx, clientY: dy }))
        d.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: dx, clientY: dy }))
        await new Promise((r) => setTimeout(r, 30))

        const groupEl = d.closest('.group')
        const tabEl = d.closest('.tab-row')
        const hoveredGroupDrop = Boolean(groupEl?.classList.contains('tab-drop-target'))
        const hoveredTabDrop = Boolean(tabEl?.classList.contains('drop-before') || tabEl?.classList.contains('drop-after'))

        d.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: dx, clientY: dy }))
        s.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: dx, clientY: dy }))
        return { hoveredGroupDrop, hoveredTabDrop }
      },
      [srcHandle, dstHandle, ratioY] as const
    )
  } finally {
    await srcHandle.dispose()
    await dstHandle.dispose()
  }
}

test('侧边栏跨分组拖拽标签：同目录可放并展开折叠分组、支持指定插位，不同目录禁止放入', async ({ launch }) => {
  const sameDir = freshDir('drag-same')
  const sameDirLegacy = process.platform === 'win32' ? legacyPathOf(sameDir) : `${sameDir}/`
  const otherDir = freshDir('drag-other')

  const h = await launch({
    store: buildStore({
      groups: [
        {
          id: 'g_src',
          name: 'SrcGroup',
          cwd: sameDir,
          tabs: [
            { id: 't_a', name: 'TabA' },
            { id: 't_b', name: 'TabB' }
          ]
        },
        {
          id: 'g_same_collapsed',
          name: 'SameCollapsed',
          cwd: sameDirLegacy,
          collapsed: true,
          tabs: [{ id: 't_c', name: 'TabC' }]
        },
        {
          id: 'g_other',
          name: 'OtherGroup',
          cwd: otherDir,
          tabs: [{ id: 't_d', name: 'TabD' }]
        }
      ],
      activeTabId: 't_a'
    })
  })
  const { page } = h
  await waitShellPrompt(page, 't_a')

  // 1. 拖到不同工作目录的分组标题与标签上：不高亮、不生效
  const otherHead = page.locator('.group-head[data-g="g_other"]')
  const rOtherHead = await dragAndDrop(page, tabRow(page, 't_a'), otherHead)
  expect(rOtherHead.hoveredGroupDrop).toBe(false)
  expect(readStore(h.userData).tabs.find((x) => x.id === 't_a')?.groupId).toBe('g_src')

  const rOtherTab = await dragAndDrop(page, tabRow(page, 't_a'), tabRow(page, 't_d'), 0.25)
  expect(rOtherTab.hoveredTabDrop).toBe(false)
  expect(readStore(h.userData).tabs.find((x) => x.id === 't_a')?.groupId).toBe('g_src')

  // 2. 拖到同工作目录（旧格式路径写法）的折叠分组标题上：标题高亮、追加到末尾、目标分组自动展开
  const sameHead = page.locator('.group-head[data-g="g_same_collapsed"]')
  await expect(page.locator('.group[data-drag-id="g_same_collapsed"]')).toHaveClass(/collapsed/)

  const rSameHead = await dragAndDrop(page, tabRow(page, 't_a'), sameHead)
  expect(rSameHead.hoveredGroupDrop).toBe(true)

  await expect.poll(() => readStore(h.userData).tabs.find((x) => x.id === 't_a')?.groupId).toBe('g_same_collapsed')
  const snapAfter1 = readStore(h.userData)
  expect(snapAfter1.groups.find((x) => x.id === 'g_src')?.tabIds).toEqual(['t_b'])
  expect(snapAfter1.groups.find((x) => x.id === 'g_same_collapsed')?.tabIds).toEqual(['t_c', 't_a'])
  expect(snapAfter1.groups.find((x) => x.id === 'g_same_collapsed')?.collapsed).toBe(false)
  await expect(page.locator('.group[data-drag-id="g_same_collapsed"]')).not.toHaveClass(/collapsed/)
  // 激活状态保持在 t_a，且顶部面包屑同步切到新分组名
  await expect(tabRow(page, 't_a')).toHaveClass(/active/)
  await expect(page.locator('#cbGroup')).toHaveText('SameCollapsed')

  // 3. 跨分组拖到目标标签上方（插到 t_c 前面）
  const rBefore = await dragAndDrop(page, tabRow(page, 't_b'), tabRow(page, 't_c'), 0.2)
  expect(rBefore.hoveredTabDrop).toBe(true)

  await expect.poll(() => readStore(h.userData).groups.find((x) => x.id === 'g_same_collapsed')?.tabIds).toEqual([
    't_b',
    't_c',
    't_a'
  ])
  expect(readStore(h.userData).groups.find((x) => x.id === 'g_src')?.tabIds).toEqual([])
  // 验证侧边栏渲染顺序与 store 一致
  const renderedIds = await page
    .locator('.group[data-drag-id="g_same_collapsed"] .group-tabs .tab-row')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-t')))
  expect(renderedIds).toEqual(['t_b', 't_c', 't_a'])

  // 4. 再从 g_same_collapsed 拖回空分组 g_src 的标题栏：空分组也能接住
  const srcHead = page.locator('.group-head[data-g="g_src"]')
  const rBackToEmpty = await dragAndDrop(page, tabRow(page, 't_b'), srcHead)
  expect(rBackToEmpty.hoveredGroupDrop).toBe(true)
  await expect.poll(() => readStore(h.userData).groups.find((x) => x.id === 'g_src')?.tabIds).toEqual(['t_b'])
  expect(readStore(h.userData).groups.find((x) => x.id === 'g_same_collapsed')?.tabIds).toEqual(['t_c', 't_a'])
})
