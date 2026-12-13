import { describe, it, expect } from 'vitest';
import { loginFailureReason } from '@db/impl/couch/CouchDBSyncStrategy';

describe('loginFailureReason', () => {
  it('a 401 from _session is refused credentials', () => {
    expect(loginFailureReason({ status: 401, name: 'unauthorized' })).toBe('credentials');
    expect(loginFailureReason({ error: 'unauthorized' })).toBe('credentials');
  });

  it('anything else means the server was not reached', () => {
    expect(loginFailureReason(new TypeError('Failed to fetch'))).toBe('unreachable');
    expect(loginFailureReason({ status: 503 })).toBe('unreachable');
    expect(loginFailureReason(undefined)).toBe('unreachable');
  });
});
