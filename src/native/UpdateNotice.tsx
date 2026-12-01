import { Component, useEffect, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { isNewBuild, versionCheck } from './app-version';

const running = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : '';
const reload = () => window.location.reload();

// Percebe quando uma versão nova da interface foi publicada com a página aberta.
function useNewVersion() {
  const [found, setFound] = useState(false);
  useEffect(() => {
    if (!import.meta.env.PROD || !running) return;
    const controller = new AbortController();
    // A página acabou de carregar o index.html: a primeira conferência espera o intervalo mínimo.
    let last = Date.now();
    const stop = () => { controller.abort(); setFound(true); };
    const check = async () => {
      if (controller.signal.aborted || document.visibilityState !== 'visible' || Date.now() - last < versionCheck.minGap) return;
      last = Date.now();
      try {
        const response = await fetch('/index.html', { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal });
        if (response.ok && isNewBuild(running, await response.text())) stop();
      } catch { /* Sem conexão: tenta de novo na próxima conferência. */ }
    };
    // Um arquivo da interface que já saiu do servidor também indica versão nova.
    const missing = () => stop();
    const timer = setInterval(check, versionCheck.every);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('online', check);
    window.addEventListener('vite:preloadError', missing);
    return () => {
      controller.abort(); clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('online', check);
      window.removeEventListener('vite:preloadError', missing);
    };
  }, []);
  return found;
}

export function UpdateNotice() {
  const found = useNewVersion();
  const [later, setLater] = useState(false);
  useEffect(() => {
    if (!later) return;
    const timer = setTimeout(() => setLater(false), versionCheck.snooze);
    return () => clearTimeout(timer);
  }, [later]);
  // A região de aviso existe desde o início para o leitor de tela anunciar quando o texto aparecer.
  return <div className="update-slot" role="status" aria-live="polite">{found && !later && <div className="update-notice">
    <RefreshCw size={18} aria-hidden="true" />
    <p><strong>Saiu uma versão nova da Nina.</strong> Recarregue a página para usar a mais recente.</p>
    <div className="update-actions">
      <button type="button" className="button secondary" onClick={() => setLater(true)}>Depois</button>
      <button type="button" className="button primary" onClick={reload}>Recarregar</button>
    </div></div>}</div>;
}

// Uma área carregada à parte pode falhar quando a página aberta é de uma versão antiga
// e o arquivo dela já saiu do servidor: mostra o motivo provável em vez de uma tela em branco.
export class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="notice" role="alert"><p>Não foi possível abrir esta área. Se a Nina acabou de ser atualizada, recarregue a página.</p>
      <button type="button" className="button secondary" onClick={reload}>Recarregar</button></div>;
  }
}
