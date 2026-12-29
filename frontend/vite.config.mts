import { defineConfig, loadEnv } from 'vite'
import type { PreviewServer, ViteDevServer } from 'vite'
import { accountServer } from './server/app.mts'

async function accounts(server: ViteDevServer | PreviewServer) {
  const app = accountServer()
  await app.ready()
  server.httpServer?.once('close', () => void app.close())
  server.middlewares.use((req, res, next) => {
    if (req.url?.startsWith('/api/')) app.routing(req, res)
    else next()
  })
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  return {
    plugins: [{ name: 'apivault-accounts', configureServer: accounts, configurePreviewServer: accounts }],
    // 开发时预先处理按需加载的钱包依赖，避免首次查看金库触发整页重载。
    optimizeDeps: { include: ['ethers'] },
    server: {
      host: '127.0.0.1',
      fs: { allow: ['.', '../protocol', '../testing/v1.json'] },
      proxy: {
        '/gateway': {
          target: env.GATEWAY_TARGET || 'http://127.0.0.1:3001',
          rewrite: path => path.replace(/^\/gateway/, ''),
        },
      },
    },
    preview: { host: '127.0.0.1' },
  }
})
