// 重命名会话弹窗预填：自动命名（ccTitle / 完整 firstPrompt）时预填当前标题，
// 兜底「会话 N」时留空；未改动直接保存不固化为手动标题，修改后保存才写入 userTitle
import type { Page } from '@playwright/test'
import { test, expect } from './helpers/app'
import { freshDir } from './helpers/paths'
import { buildStore } from './helpers/store-fixture'
import { clickMenu, menuItems, storeSnapshot } from './helpers/ui'

async function openSessionMenu(page: Page, sessionId: string): Promise<void> {
  const item = page.locator(`.sess-item[data-session-id="${sessionId}"]`)
  if (!(await item.isVisible())) {
    await page.locator('#sessionSelect').click()
  }
  await expect(item).toBeVisible()
  await item.click({ button: 'right' })
}

test('会话重命名预填自动标题，未改动保存不锁定 userTitle，兜底名留空', async ({ launch }) => {
  const cwd = freshDir('session-rename')
  const longPrompt = '这是一条超过三十个字符的首条用户消息用来验证重命名时完整预填而不是截断'
  const h = await launch({
    store: buildStore({
      groups: [
        {
          id: 'g_ren',
          name: 'RenameGroup',
          cwd,
          tabs: [
            {
              id: 't_ren',
              name: 'AgentTab',
              kind: 'claude',
              stack: ['s_prompt', 's_cc', 's_legacy', 's_empty']
            }
          ]
        }
      ],
      sessions: [
        { id: 's_prompt', firstPrompt: longPrompt },
        { id: 's_cc', ccTitle: '自动标题CC', firstPrompt: '不会被优先展示的首条消息' },
        { id: 's_legacy', ccTitle: 'AgentTab', firstPrompt: '旧版同名ccTitle应回退首条消息' },
        { id: 's_empty' }
      ],
      activeTabId: 't_ren'
    })
  })
  const { page } = h
  const modalInput = page.locator('#modal-name')
  const modalOk = page.locator('#modal-ok')

  // 1. 首条消息超过 30 字：弹窗预填完整原文；直接点保存不写入 userTitle
  await expect(page.locator('#sessTitle')).toHaveText(longPrompt.slice(0, 30) + '…')
  await openSessionMenu(page, 's_prompt')
  expect(await menuItems(page)).not.toContain('清除自定义标题')
  await clickMenu(page, '重命名会话')
  await expect(modalInput).toHaveValue(longPrompt)
  await modalOk.click()
  await expect(modalInput).toBeHidden()
  await expect
    .poll(async () => (await storeSnapshot(page)).sessions.find((s) => s.id === 's_prompt')?.userTitle ?? null)
    .toBeNull()

  // 修改后再保存：写入 userTitle，右键菜单出现「清除自定义标题」
  await openSessionMenu(page, 's_prompt')
  expect(await menuItems(page)).not.toContain('清除自定义标题')
  await clickMenu(page, '重命名会话')
  await expect(modalInput).toHaveValue(longPrompt)
  await modalInput.fill('手动微调标题')
  await modalOk.click()
  await expect
    .poll(async () => (await storeSnapshot(page)).sessions.find((s) => s.id === 's_prompt')?.userTitle ?? null)
    .toBe('手动微调标题')
  await expect(page.locator('#sessTitle')).toHaveText('手动微调标题')

  await openSessionMenu(page, 's_prompt')
  expect(await menuItems(page)).toContain('清除自定义标题')
  await clickMenu(page, '清除自定义标题')
  await expect
    .poll(async () => (await storeSnapshot(page)).sessions.find((s) => s.id === 's_prompt')?.userTitle ?? null)
    .toBeNull()
  await expect(page.locator('#sessTitle')).toHaveText(longPrompt.slice(0, 30) + '…')

  // 2. ccTitle 自动标题：预填 ccTitle，直接点保存不写入 userTitle
  await openSessionMenu(page, 's_cc')
  await clickMenu(page, '重命名会话')
  await expect(modalInput).toHaveValue('自动标题CC')
  await modalOk.click()
  await expect(modalInput).toBeHidden()
  await expect
    .poll(async () => (await storeSnapshot(page)).sessions.find((s) => s.id === 's_cc')?.userTitle ?? null)
    .toBeNull()

  // 3. ccTitle 与标签页同名（旧版遗留）：跳过 ccTitle，预填 firstPrompt
  await openSessionMenu(page, 's_legacy')
  await clickMenu(page, '重命名会话')
  await expect(modalInput).toHaveValue('旧版同名ccTitle应回退首条消息')
  await page.locator('#modal-cancel').click()

  // 4. 仅兜底名「会话 N」：弹窗输入框留空，输入新名字后保存生效
  await openSessionMenu(page, 's_empty')
  await clickMenu(page, '重命名会话')
  await expect(modalInput).toHaveValue('')
  await modalInput.fill('新建手动名')
  await modalOk.click()
  await expect
    .poll(async () => (await storeSnapshot(page)).sessions.find((s) => s.id === 's_empty')?.userTitle ?? null)
    .toBe('新建手动名')
})
