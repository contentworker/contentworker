import {
  createWorkerLoaderRuntime,
  type WorkerLoaderBinding,
} from '../../../src/plugins-cf-loader';

const bundle = `
export class Plugin {
  onEntryBeforeSave({ title }) {
    const trimmed = title.trim();
    return trimmed ? { payload: { title: trimmed } } : { veto: { reason: 'A title is required' } };
  }
}`;

// Invoke the installed bundle from the host worker, as the production adapter does.
export default {
  async fetch(request: Request, env: { LOADER: WorkerLoaderBinding }): Promise<Response> {
    const result = await createWorkerLoaderRuntime(env.LOADER).invoke(
      {
        pluginId: 'com.example.title',
        bundle,
        entrypoint: 'index.js',
        checksum: 'fixture-title-v1',
        hook: 'entry:beforeSave',
        payload: await request.json(),
        scope: { spaceId: 'shop', environmentId: 'main' },
        capabilities: [],
        allowedHosts: [],
      },
      {},
    );
    return Response.json(result);
  },
};
