import { createReadStream, existsSync } from 'node:fs'
import { join, extname, resolve } from 'node:path'
import { accountServer } from './app.mts'

// 独立部署仅提供静态页面和 Web 账户服务，不对外代理本机链或 C 网关。
const root = resolve(import.meta.dirname, '../dist')
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
}
export function site(filename?: string, origin?: string) {
  const app = accountServer(filename, origin)
  app.get('/*', async (req, reply) => {
    const path = req.url.split('?')[0]
    const file = path === '/' ? '/index.html' : path
    if (!/^\/(index\.html|mark\.svg|vault\.svg|assets\/[a-z\d_.-]+\.(?:js|css|woff2|svg))$/i.test(file) ||
        !existsSync(join(root, file))) return reply.code(404).send({ message: '未找到资源' })
    reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    return reply.type(types[extname(file)]).send(createReadStream(join(root, file)))
  })
  return app
}

if (import.meta.main) {
  if (!existsSync(join(root, 'index.html'))) throw new Error('请先执行 npm --prefix frontend run build')
  const app = site(undefined, process.env.APIVAULT_ORIGIN)
  console.log('ApiVault', await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT || 4174) }))
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void app.close())
}
