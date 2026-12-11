import { build } from 'esbuild'
import { chmod, rm } from 'node:fs/promises'
import {writeNotices} from './notices.mjs'
for (const file of ['dist/browser-bar.js','dist/browser-preload.cjs']) await rm(file,{force:true})
const main=await build({entryPoints:['src/main.ts'],outfile:'dist/main.js',platform:'node',target:'node22',format:'esm',bundle:true,metafile:true,external:['electron'],
  banner:{js:"import {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"}})
await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  banner: {
    js: "#!/usr/bin/env node\nimport {createRequire as createNodeRequire} from 'node:module'; const require=createNodeRequire(import.meta.url);"
  }
})
await chmod('dist/cli.js', 0o755)
await build({
  entryPoints: ['src/plugin-sdk.ts'],
  outfile: 'dist/plugin-sdk.js',
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true
})
const ui=await build({
  entryPoints: ['src/ui/app.tsx'], bundle: true, outfile: 'dist/ui.js', target: 'chrome140',
  define: { 'process.env.NODE_ENV': '"production"' }, minify: true, logLevel: 'info',metafile:true
})
await writeNotices(main.metafile,ui.metafile)
