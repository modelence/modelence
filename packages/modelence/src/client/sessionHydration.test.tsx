import { afterEach, expect, test, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { hydrateSession, useSession } from './session';

function Greeting() {
  const { user } = useSession();
  return <p>{user ? user.handle : 'guest'}</p>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// react reads the server snapshot while hydrating, so render with it in the browser
test('the hydration snapshot of useSession matches the signed-in ssr user', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

  hydrateSession({
    configs: {},
    session: { authToken: 'token' },
    user: { id: 'user-1', handle: 'ada', roles: [] },
  });

  expect(renderToString(<Greeting />)).toBe('<p>ada</p>');
});
