import { join } from 'node:path'
import { notarizeApp } from './notarize.mjs'

export default async function afterSign(context) {
  if (process.env.DSHC_NOTARIZE !== '1') {
    process.stdout.write('notarization_not_requested\n')
    return
  }
  const product = context.packager.appInfo.productFilename
  const appPath = join(context.appOutDir, `${product}.app`)
  const result = await notarizeApp(appPath)
  process.stdout.write(`${JSON.stringify({ type: 'notarization_ok', id: result.id, status: result.status })}\n`)
}
