import { describe, expect, it } from 'vitest';
import { adminApi } from './client';

describe('retired Admin expert review API', () => {
  it('does not expose legacy review, catalog or creation methods', () => {
    for (const method of [
      'expertSubmissions',
      'expertSubmission',
      'approveExpertSubmission',
      'rejectExpertSubmission',
      'withdrawExpertVersion',
      'createExpertSubmission',
    ]) {
      expect(adminApi).not.toHaveProperty(method);
    }
  });
});
