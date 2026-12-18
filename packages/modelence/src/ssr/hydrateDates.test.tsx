import { Writable } from 'node:stream';
import { QueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { modelenceQuery } from '../client/query';
import { ModelenceQueryProvider } from '../client/queryProvider';
import type { Context } from '../methods/types';
import { renderSsrTreeStream } from './render';
import { installSsrCallMethodTransport } from './transport';

const timestamp = '2026-01-02T03:04:05.000Z';
const todos = [{ createdAt: new Date(timestamp), title: timestamp, dueAt: null }];

vi.mock('../methods', () => ({
  runMethod: async (name: string) =>
    name === '_system.session.init' ? { user: null, configs: {} } : todos,
}));

const todosQuery = modelenceQuery<typeof todos>('todos.list');

function Todos() {
  const { data } = useSuspenseQuery(todosQuery);
  return <time>{data[0].createdAt.toISOString()}</time>;
}

test('ssr restores dates in the query cache without converting date-like strings', async () => {
  const restore = installSsrCallMethodTransport();
  const client = new QueryClient();
  try {
    const stream = await renderSsrTreeStream({
      callContext: {} as Context,
      loadingElement: null,
      routesElement: <Todos />,
    });
    await stream.pipe(new Writable({ write: (_chunk, _encoding, done) => done() }));

    vi.stubGlobal('document', {
      getElementById: (id: string) =>
        id === '__MODELENCE_QUERY_STATE__' ? { textContent: stream.getQueryState() } : null,
    });
    const html = renderToString(
      <ModelenceQueryProvider client={client}>
        <Todos />
      </ModelenceQueryProvider>
    );

    expect(html).toBe(`<time>${timestamp}</time>`);
    expect(client.getQueryData(todosQuery.queryKey)).toEqual(todos);
  } finally {
    vi.unstubAllGlobals();
    client.clear();
    restore();
  }
});
