// 状态图标着色：子 Agent 运行中时把图标里的 currentColor 换成左蓝右绿的线性渐变
export function statusIconHtml(html: string, status: string, gid: string): string {
  if (status !== 'sub-running') {
    return html
  }
  const defs =
    `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="0">` +
    `<stop class="sg-blue" offset="50%"/><stop class="sg-green" offset="50%"/>` +
    `</linearGradient></defs>`
  return html
    .replace(/^<svg[^>]*>/, (m) => m + defs)
    .replace(/currentColor/g, `url(#${gid})`)
}

export function statusGradientId(prefix: string, key: string): string {
  return `${prefix}-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}
