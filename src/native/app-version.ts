// Aviso de versão nova. Cada build grava um identificador no próprio código e numa
// meta do index.html; quem está com a Nina aberta compara os dois de tempos em tempos.
export const BUILD_META = 'nina-build';
export const versionCheck = {
  every: 5 * 60_000, // conferência periódica, só com a aba visível
  minGap: 60_000, // intervalo mínimo entre duas conferências
  snooze: 10 * 60_000, // quanto tempo o aviso some depois de “Depois”
} as const;

// Identificador do build publicado, lido do index.html.
export function buildOf(html: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!new RegExp(`\\bname=["']${BUILD_META}["']`, 'i').test(tag)) continue;
    return /\bcontent=["']([^"']{1,100})["']/i.exec(tag)?.[1] ?? null;
  }
  return null;
}

// Só é versão nova quando o HTML publicado traz um identificador diferente do que está rodando.
export function isNewBuild(running: string, html: string) {
  const published = buildOf(html);
  return Boolean(running && published && published !== running);
}
