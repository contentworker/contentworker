import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

/** Call Worker Loader inside the host isolate so its RPC stubs never cross a test-pool proxy. */
export async function startLoaderHost(entrypoint: string): Promise<Miniflare> {
  const bundle = await build({
    entryPoints: [entrypoint],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2023',
    write: false,
    external: ['cloudflare:*'],
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]?.text ?? '',
      // Production's date (apps/api/wrangler.jsonc).
      compatibilityDate: '2026-10-01',
      compatibilityFlags: ['nodejs_compat'],
      workerLoaders: { LOADER: {} },
    }),
  );
  await mf.ready;
  return mf;
}
