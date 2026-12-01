import path from 'path';
import { readdirSync, readFileSync } from 'fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react-swc';

// Fontes e decodificadores que o leitor de PDF busca sob demanda, servidos pelo
// próprio site e com a versão no caminho. Os decodificadores são os que dispensam
// WebAssembly, para a política de segurança da página não precisar ser afrouxada.
const pdfRoot = path.resolve(__dirname, 'node_modules/pdfjs-dist');
const pdfBase = `assets/pdfjs-${JSON.parse(readFileSync(path.join(pdfRoot, 'package.json'), 'utf8')).version}/`;
const pdfFiles = () => ['cmaps', 'standard_fonts', 'wasm'].flatMap(folder => readdirSync(path.join(pdfRoot, folder))
  .filter(name => folder !== 'wasm' || name.endsWith('_nowasm_fallback.js') || name.startsWith('LICENSE')).map(name => `${folder}/${name}`));
const pdfResources: Plugin = {
  name: 'pdf-resources',
  generateBundle() { for (const file of pdfFiles()) this.emitFile({ type: 'asset', fileName: pdfBase + file, source: readFileSync(path.join(pdfRoot, file)) }); },
  configureServer(server) {
    const allowed = new Set(pdfFiles());
    server.middlewares.use('/' + pdfBase, (request, response, next) => {
      const file = (request.url ?? '').split('?')[0].replace(/^\//, '');
      if (!allowed.has(file)) return next();
      if (file.endsWith('.js')) response.setHeader('content-type', 'application/javascript');
      response.end(readFileSync(path.join(pdfRoot, file)));
    });
  },
};

// Identificador de cada build, no código e numa meta do index.html. Quem estiver com
// uma versão antiga aberta percebe a diferença e recebe o aviso para recarregar.
const buildId = new Date().toISOString();
const buildMeta: Plugin = {
  name: 'build-id',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'nina-build', content: buildId }, injectTo: 'head' }],
};

export default defineConfig(({ mode }) => {
  return {
    server: {
      host: "127.0.0.1",
      port: 8080,
      strictPort: true,
    },
    plugins: [
      react(),
      pdfResources,
      buildMeta,
    ].filter(Boolean),
    define: { __PDF_RESOURCES__: JSON.stringify('/' + pdfBase), __BUILD_ID__: JSON.stringify(buildId) },
    worker: { format: 'es' },
    // Só no desenvolvimento: evita recarregar a página no primeiro uso.
    optimizeDeps: { include: ['mediabunny', 'pdfjs-dist/legacy/build/pdf.mjs', 'libheif-js/libheif/libheif.js'] },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      }
    }
  };
});
