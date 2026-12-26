import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareSpec } from './deploySpec';
import { formatAppSpec, readAppSpecFile } from './appSpec';
import { resolveAppRoot } from './appRoot';
import { resolveTargetFromOptions } from './deployTarget';

let dir: string;
let logged: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'modelence-plan-'));
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    logged.push(line);
  });
  await mkdir(join(dir, 'apps/api'), { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('modelence.config.json presence', () => {
  it('fails with the agent prompt when the file is missing', async () => {
    await expect(prepareSpec(dir)).rejects.toThrow(
      [
        `modelence.config.json not found in ${dir}.`,
        'Modelence Cloud builds and runs your app exactly as this file describes (install, build and start commands, Node.js version, static directories).',
        'Ask your coding agent to create it with this prompt:',
        '',
        '  Use https://docs.modelence.com/deploy/setup.md to set up Modelence deployment for this project',
        '',
        'Reference: https://docs.modelence.com/deploy/setup',
      ].join('\n')
    );
  });

  it('returns the file as written and prints the plan', async () => {
    const spec = {
      resources: {
        app: {
          type: 'service',
          build: { commands: ['npm ci', 'npm run build'] },
          start: { commands: ['node .'] },
        },
      },
    };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify(spec));
    expect(await prepareSpec(dir)).toEqual(spec);
    expect(logged[0]).toBe('Build plan (modelence.config.json):');
    expect(logged).toContain('  build:   npm ci');
    expect(logged).toContain('  build:   npm run build');
    expect(logged).toContain('  start:   node .');
  });
});

describe('Modelence framework apps', () => {
  const service = { app: { type: 'service', start: { commands: ['npm start'] } } };
  const dependOnModelence = () =>
    writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { modelence: '^0.18.0' } })
    );

  it('adds the MongoDB the file leaves out, without touching the file', async () => {
    await dependOnModelence();
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify({ resources: service }));
    expect(await prepareSpec(dir)).toEqual({
      resources: { ...service, db: { type: 'mongodb' } },
    });
    expect(logged).toContain('  db:      db (mongodb)');
    expect(logged).toContain('  (db added: a Modelence app always needs it)');
    expect(await readAppSpecFile(dir)).toEqual({ resources: service });
  });

  it('keeps the one the file declares, under its own name', async () => {
    await dependOnModelence();
    const spec = { resources: { ...service, main: { type: 'mongodb' }, db: { type: 'redis' } } };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify(spec));
    expect(await prepareSpec(dir)).toEqual(spec);
  });

  // Elastic is gone: an older file that still declares it deploys as it is.
  it('no longer adds Elastic, and keeps one the file declares', async () => {
    await dependOnModelence();
    const spec = { resources: { ...service, metrics: { type: 'elastic' } } };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify(spec));
    expect(await prepareSpec(dir)).toEqual({
      resources: { ...spec.resources, db: { type: 'mongodb' } },
    });
  });

  it('picks a free name when db is taken', async () => {
    await dependOnModelence();
    const spec = {
      resources: { ...service, db: { type: 'postgres' }, metrics: { type: 'telemetry' } },
    };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify(spec));
    expect(await prepareSpec(dir)).toEqual({
      resources: {
        ...spec.resources,
        'db-2': { type: 'mongodb' },
      },
    });
  });

  it('finds the framework in a service root', async () => {
    await mkdir(join(dir, 'apps/web'), { recursive: true });
    await writeFile(
      join(dir, 'apps/web/package.json'),
      JSON.stringify({ dependencies: { modelence: '^0.18.0' } })
    );
    const resources = { web: { type: 'service', root: 'apps/web' } };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify({ resources }));
    expect(await prepareSpec(dir)).toEqual({
      resources: { ...resources, db: { type: 'mongodb' } },
    });
  });

  it('adds nothing to an app that does not depend on modelence', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { express: '^4' } }));
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify({ resources: service }));
    expect(await prepareSpec(dir)).toEqual({ resources: service });
  });
});

describe('modelence.config.json parsing', () => {
  it('accepts comments and trailing commas', async () => {
    await writeFile(
      join(dir, 'modelence.config.json'),
      `{
        // Built by Vite, served by the platform.
        "resources": {
          "web": {
            "type": "service",
            "build": { "commands": ["npm ci", "npm run build",] /* no server */ },
            "static": [{ "path": "/", "dir": "dist" },],
          },
        },
      }`
    );
    expect(await readAppSpecFile(dir)).toEqual({
      resources: {
        web: {
          type: 'service',
          build: { commands: ['npm ci', 'npm run build'] },
          static: [{ path: '/', dir: 'dist' }],
        },
      },
    });
  });

  it('reports the position of malformed JSON', async () => {
    await writeFile(join(dir, 'modelence.config.json'), '{\n  "resources": { "app" "x" }\n}');
    await expect(readAppSpecFile(dir)).rejects.toThrow(/not valid JSON: .* at line 2/);
  });

  it('rejects anything that is not an object', async () => {
    await writeFile(join(dir, 'modelence.config.json'), '["node"]');
    await expect(readAppSpecFile(dir)).rejects.toThrow('must contain a JSON object');
  });

  it('rejects unknown top-level keys by name', async () => {
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify({ builds: {}, web: {} }));
    await expect(prepareSpec(dir)).rejects.toThrow('unknown key "builds"');
  });

  it("accepts a service's watch paths and prints them in the plan", async () => {
    const spec = {
      resources: {
        app: { type: 'service', watchPaths: ['apps/api', 'shared', 'package-lock.json'] },
      },
    };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify(spec));
    expect(await prepareSpec(dir)).toEqual(spec);
    expect(logged).toContain('  watch:   apps/api, shared, package-lock.json');
  });

  it.each([[], 'shared', ['shared', 42], ['  ']])(
    'rejects watch paths that are not a list of paths (%j)',
    async (watchPaths) => {
      await writeFile(
        join(dir, 'modelence.config.json'),
        JSON.stringify({ resources: { app: { type: 'service', watchPaths } } })
      );
      await expect(prepareSpec(dir)).rejects.toThrow(
        '"resources.app.watchPaths" must be a non-empty list of paths'
      );
    }
  );

  it("accepts a service's ports and prints them in the plan", async () => {
    const spec = { resources: { app: { type: 'service', ports: [3000, 9090] } } };
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify(spec));
    expect(await prepareSpec(dir)).toEqual(spec);
    expect(logged).toContain('  ports:   3000, 9090');
  });

  it.each([8000, [], ['8000'], [80.5], [0], [65536]])(
    'rejects ports that are not a list of port numbers (%j)',
    async (ports) => {
      await writeFile(
        join(dir, 'modelence.config.json'),
        JSON.stringify({ resources: { app: { type: 'service', ports } } })
      );
      await expect(prepareSpec(dir)).rejects.toThrow(
        '"resources.app.ports" must be a non-empty list of port numbers'
      );
    }
  );

  it('rejects sections of the wrong kind', async () => {
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify({ env: ['A'] }));
    await expect(prepareSpec(dir)).rejects.toThrow('"env" must be an object');
    await writeFile(join(dir, 'modelence.config.json'), JSON.stringify({ resources: [] }));
    await expect(prepareSpec(dir)).rejects.toThrow('"resources" must be an object');
  });

  it('rejects empty commands before anything is packed', async () => {
    await writeFile(
      join(dir, 'modelence.config.json'),
      JSON.stringify({
        resources: { app: { type: 'service', build: { commands: ['npm ci', ''] } } },
      })
    );
    await expect(prepareSpec(dir)).rejects.toThrow(
      '"resources.app.build.commands.1" must not be empty'
    );
    await writeFile(
      join(dir, 'modelence.config.json'),
      JSON.stringify({ resources: { app: { type: 'service', start: { commands: ['  '] } } } })
    );
    await expect(prepareSpec(dir)).rejects.toThrow(
      '"resources.app.start.commands.0" must not be empty'
    );
  });

  it.each([
    [{ start: 'node .' }, '"resources.app.start" must be an object with a "commands" array'],
    [{ build: {} }, '"resources.app.build" must be an object with a "commands" array'],
    [{ build: { commands: 'npm ci' } }, '"resources.app.build" must be an object'],
    [{ start: { commands: [42] } }, '"resources.app.start.commands.0" must be a string'],
  ])('rejects malformed command lists before printing the plan (%j)', async (fields, message) => {
    await writeFile(
      join(dir, 'modelence.config.json'),
      JSON.stringify({ resources: { app: { type: 'service', ...fields } } })
    );
    await expect(prepareSpec(dir)).rejects.toThrow(message);
  });

  it('rejects a resource that is not an object', async () => {
    await writeFile(
      join(dir, 'modelence.config.json'),
      JSON.stringify({ resources: { app: null } })
    );
    await expect(prepareSpec(dir)).rejects.toThrow('"resources.app" must be an object');
  });
});

describe('root', () => {
  it('accepts a subdirectory inside the project', async () => {
    await writeFile(
      join(dir, 'modelence.config.json'),
      JSON.stringify({ resources: { api: { type: 'service', root: 'apps/api' } } })
    );
    expect((await prepareSpec(dir)).resources?.api).toMatchObject({ root: 'apps/api' });
    expect(logged).toContain('  root:    apps/api');
  });

  it('rejects a directory that does not exist', async () => {
    await writeFile(
      join(dir, 'modelence.config.json'),
      JSON.stringify({ resources: { app: { type: 'service', root: 'missing' } } })
    );
    await expect(prepareSpec(dir)).rejects.toThrow('root "missing" does not exist');
  });

  it('rejects a file', async () => {
    await writeFile(join(dir, 'apps/api/index.js'), '');
    await expect(resolveAppRoot(dir, 'apps/api/index.js')).rejects.toThrow('must be a directory');
  });

  it('rejects traversal, absolute paths and symlinks outside the uploaded tree', async () => {
    await expect(resolveAppRoot(dir, '..')).rejects.toThrow('inside the project');
    await expect(resolveAppRoot(dir, tmpdir())).rejects.toThrow('relative directory');
    await symlink(tmpdir(), join(dir, 'outside'));
    await expect(resolveAppRoot(dir, 'outside')).rejects.toThrow('inside the project');
  });
});

describe('plan formatting', () => {
  it('prints an empty build as none and missing keys as their default', () => {
    const lines = formatAppSpec({
      resources: { app: { type: 'service', build: { commands: [] } } },
    });
    expect(lines).toContain('  build:   (none)');
    expect(lines).toContain('  start:   (none)');
    expect(formatAppSpec({ resources: { app: { type: 'service' } } })).toEqual([
      '  image:   default (node-22-slim)',
      '  build:   default (npm install)',
      '  start:   (none)',
    ]);
    // Nothing declared is nothing to print; the server reports the default.
    expect(formatAppSpec({})).toEqual([]);
  });

  it('lists declared variables and static mounts', () => {
    const lines = formatAppSpec({
      resources: {
        app: {
          type: 'service',
          image: 'node-20-alpine',
          start: { commands: ['node server.js'] },
          static: [{ path: '/', dir: 'client/dist' }],
        },
      },
      env: { VITE_BASE: { type: 'text' }, API_KEY: { type: 'secret' } },
    });
    expect(lines).toContain('  image:   node-20-alpine');
    expect(lines).toContain('  static:  / -> client/dist/');
    expect(lines).toContain('  env:     VITE_BASE (text)');
    expect(lines).toContain('  env:     API_KEY (secret)');
  });

  // The Dockerfile defines the image and build, and its CMD runs without start.
  it("prints a Dockerfile service's Dockerfile and ports instead of the Node.js defaults", () => {
    expect(
      formatAppSpec({
        resources: {
          worker: {
            type: 'service',
            root: 'worker',
            dockerfile: 'Dockerfile',
            ports: [8080, 9090],
          },
        },
      })
    ).toEqual([
      '  root:    worker',
      '  dockerfile: Dockerfile',
      "  start:   (the Dockerfile's CMD)",
      '  ports:   8080, 9090',
    ]);
    expect(
      formatAppSpec({
        resources: {
          worker: {
            type: 'service',
            dockerfile: 'worker/Dockerfile',
            start: { commands: ['python -m worker'] },
          },
        },
      })
    ).toEqual(['  dockerfile: worker/Dockerfile', '  start:   python -m worker']);
  });

  it('labels each resource only when there is more than one', () => {
    expect(formatAppSpec({ resources: { api: { type: 'service' } } })).not.toContain(
      '  resource: api'
    );
    const lines = formatAppSpec({
      resources: { api: { type: 'service' }, web: { type: 'service' } },
    });
    expect(lines).toContain('  resource: api');
    expect(lines).toContain('  resource: web');
  });

  it("lists the platform's mongodb and elastic apart from the service", () => {
    expect(
      formatAppSpec({
        resources: {
          api: { type: 'service', start: { commands: ['node server.js'] } },
          db: { type: 'mongodb' },
          metrics: { type: 'elastic' },
        },
      })
    ).toEqual([
      '  image:   default (node-22-slim)',
      '  build:   default (npm install)',
      '  start:   node server.js',
      '  db:      db (mongodb)',
      '  metrics: metrics (elastic)',
    ]);
  });

  it('lists managed resources apart from the service, with what each variable takes', () => {
    expect(
      formatAppSpec({
        resources: {
          api: { type: 'service', start: { commands: ['node server.js'] } },
          'main-db': { type: 'postgres' },
          cache: { type: 'redis' },
          telemetry: { type: 'telemetry' },
          uploads: { type: 's3' },
          assets: { type: 's3', publicPaths: ['images', 'users/avatars'] },
        },
        env: {
          DATABASE_URL: { type: 'resource', resource: 'main-db', output: 'url' },
          S3_BUCKET: { type: 'resource', resource: 'uploads', output: 'bucket' },
          OTEL_EXPORTER_OTLP_ENDPOINT: {
            type: 'resource',
            resource: 'telemetry',
            output: 'endpoint',
          },
        },
      })
    ).toEqual([
      '  image:   default (node-22-slim)',
      '  build:   default (npm install)',
      '  start:   node server.js',
      '  db:      main-db (postgres)',
      '  db:      cache (redis)',
      '  telemetry: telemetry',
      '  bucket:  uploads (s3)',
      '  bucket:  assets (s3, public: images, users/avatars)',
      '  env:     DATABASE_URL (main-db.url)',
      '  env:     S3_BUCKET (uploads.bucket)',
      '  env:     OTEL_EXPORTER_OTLP_ENDPOINT (telemetry.endpoint)',
    ]);
  });

  // The file isn't validated yet here: a misspelled type is shown as a service.
  it('does not take a misspelled type for a managed resource', () => {
    const lines = formatAppSpec({
      resources: { api: { type: 'servce' } },
    } as unknown as Parameters<typeof formatAppSpec>[0]);
    expect(lines).toContain('  image:   default (node-22-slim)');
    expect(lines.some((line) => line.startsWith('  db:'))).toBe(false);
  });
});

describe('deploy target precedence', () => {
  const project = { appId: 'app-id' };
  it('takes the environment only from --env, and the app from --app or the saved app', () => {
    expect(resolveTargetFromOptions({ app: 'other', env: 'staging' }, project)).toEqual({
      appAlias: 'other',
      envAlias: 'staging',
    });
    expect(resolveTargetFromOptions({ env: 'staging' }, project)).toEqual({
      appId: 'app-id',
      envAlias: 'staging',
    });
    // Nothing named: picked in the browser (or refused in CI).
    expect(resolveTargetFromOptions({}, project)).toBeNull();
    expect(resolveTargetFromOptions({}, {})).toBeNull();
    expect(() => resolveTargetFromOptions({ app: 'other' }, project)).toThrow('Pass both');
    expect(() => resolveTargetFromOptions({ env: 'staging' }, {})).toThrow('Pass both');
  });
});
