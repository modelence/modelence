const SESSION_KEY = 'modelence.session';

function hasLocalStorage(): boolean {
  try {
    return Boolean(globalThis.localStorage);
  } catch {
    // Reading it throws when the browser is set to block site data.
    return false;
  }
}

export function getLocalStorageSession() {
  if (!hasLocalStorage()) {
    return null;
  }

  const sessionJson = globalThis.localStorage.getItem(SESSION_KEY);
  try {
    return sessionJson ? JSON.parse(sessionJson) : null;
  } catch (e) {
    console.error('Error parsing session from localStorage', e);
    return null;
  }
}

export function setLocalStorageSession(session: object | null) {
  if (session === null) {
    clearLocalStorageSession();
    return;
  }
  if (!hasLocalStorage()) {
    return;
  }

  globalThis.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearLocalStorageSession() {
  if (!hasLocalStorage()) {
    return;
  }

  globalThis.localStorage.removeItem(SESSION_KEY);
}
