import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  return {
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
