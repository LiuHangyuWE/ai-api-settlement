import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  return {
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
