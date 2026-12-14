import { join } from 'path';
import { createJiti } from 'jiti';
import { z } from 'zod';
import type { ModelenceConfig } from '../types';

const configSchema = z.object({
  serverDir: z.string(),
  serverEntry: z.string(),
  postBuildCommand: z.string().optional(),
});

export async function loadModelenceConfig(): Promise<ModelenceConfig> {
  const configPath = join(process.cwd(), 'modelence.config.ts');

  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    requireCache: false,
  });

  /*
    The default export itself. Without `default: true`, jiti returns a proxy
    that reads `serverDir` from the default export but doesn't say it has
    that key ('serverDir' in it is false), and zod 4 checks for each key
    before reading it, so every field came out missing.
  */
  const configModule = await jiti.import(configPath, { default: true });
  if (typeof configModule !== 'object') {
    throw new Error('modelence.config.ts should export an object');
  }

  return configSchema.parse(configModule);
}
