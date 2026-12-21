import { beforeEach, expect, it, vi } from 'vitest';
import { adminApi, publicApi, setAuthToken } from './client';
import type { ActivateInvitationInput } from './client';

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal('fetch', fetchMock);

function response(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  } as Response;
}

function url(path: string): string {
  return new URL(path, window.location.origin).toString();
}

beforeEach(() => {
  fetchMock.mockReset();
  setAuthToken('existing-admin-token');
});

it('keeps invitation management on Admin endpoints', async () => {
  const invitation = {
    invitationId: 'inv-1', codeSuffix: 'WXYZ', status: 'active', createdBy: 'owner-1',
    createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-08T00:00:00Z',
  };
  fetchMock
    .mockResolvedValueOnce(response({ invitations: [invitation] }))
    .mockResolvedValueOnce(response({ invitation, code: 'DSHC-SECRET' }))
    .mockResolvedValueOnce(response({ ...invitation, status: 'revoked' }));

  await adminApi.invitations();
  await adminApi.createInvitation({ expiresInHours: 72, internalNote: 'beta' });
  await adminApi.revokeInvitation('inv/1');

  expect(fetchMock).toHaveBeenNthCalledWith(1, url('/v1/admin/invitations'), expect.objectContaining({ method: 'GET' }));
  expect(fetchMock).toHaveBeenNthCalledWith(2, url('/v1/admin/invitations'), expect.objectContaining({
    method: 'POST', body: JSON.stringify({ expiresInHours: 72, internalNote: 'beta' }),
  }));
  expect(fetchMock).toHaveBeenNthCalledWith(3, url('/v1/admin/invitations/inv%2F1/revoke'), expect.objectContaining({ method: 'POST' }));
  for (const call of fetchMock.mock.calls) {
    expect(call[1].headers.Authorization).toBe('Bearer existing-admin-token');
  }
});

it('never sends an existing Admin token with public activation requests', async () => {
  fetchMock.mockResolvedValue(response({
    invitationId: 'inv-1', verificationId: 'ivf-1', email: 'guest@example.com',
    activationToken: 'iva-secret', token: 'adm-new', expiresAt: '2026-01-01T00:15:00Z',
    resendAfterSeconds: 60, user: { id: 'usr-1', role: 'member' },
  }));
  const activation: ActivateInvitationInput = {
    requestId: 'req-1', verificationId: 'ivf-1', activationToken: 'iva-secret',
    displayName: 'Guest', password: 'password-123', acceptedTerms: true, acceptedPrivacy: true,
  };

  await publicApi.validateInvitation('DSHC-CODE');
  await publicApi.createInvitationEmailVerification({ invitationId: 'inv-1', email: 'guest@example.com' });
  await publicApi.confirmInvitationEmailVerification('ivf/1', '123456');
  await publicApi.activateInvitation(activation);

  expect(fetchMock).toHaveBeenNthCalledWith(1, url('/v1/invitations/validate'), expect.objectContaining({
    method: 'POST', body: JSON.stringify({ code: 'DSHC-CODE' }),
  }));
  expect(fetchMock).toHaveBeenNthCalledWith(2, url('/v1/invitations/email-verifications'), expect.objectContaining({ method: 'POST' }));
  expect(fetchMock).toHaveBeenNthCalledWith(3, url('/v1/invitations/email-verifications/ivf%2F1/confirm'), expect.objectContaining({ method: 'POST' }));
  expect(fetchMock).toHaveBeenNthCalledWith(4, url('/v1/invitations/activate'), expect.objectContaining({
    method: 'POST', body: JSON.stringify(activation),
  }));
  for (const call of fetchMock.mock.calls) {
    expect(call[1].headers.Authorization).toBeUndefined();
  }
});
