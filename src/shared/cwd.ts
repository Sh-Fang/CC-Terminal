// 分组工作目录规范化与同目录判断：主进程和渲染进程共用

/** 路径统一成本机分隔符并去掉末尾分隔符；Windows 盘符大写，盘符根保留成 D:\ */
export function normalizeCwd(raw: string, isWin: boolean): string {
  let p = raw.trim()
  if (!p) {
    return p
  }
  if (isWin) {
    p = p.replace(/\//g, '\\').replace(/\\+$/, '').replace(/^[a-z]:/, (d) => d.toUpperCase())
    return /^[A-Z]:$/.test(p) ? p + '\\' : p
  } else {
    p = p.replace(/\/+$/, '')
    return p || '/'
  }
}

/** 判断两个工作目录是否指向同一路径（Windows 不区分大小写） */
export function isSameCwd(a: string, b: string, isWin: boolean): boolean {
  const na = normalizeCwd(a, isWin)
  const nb = normalizeCwd(b, isWin)
  return isWin ? na.toLowerCase() === nb.toLowerCase() : na === nb
}
