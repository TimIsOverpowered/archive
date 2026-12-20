import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { isYoutubeUploadLimitError } from '../../../src/services/youtube/upload.ts';

describe('isYoutubeUploadLimitError', () => {
  it('matches the uploadLimitExceeded reason on a Gaxios error', () => {
    const err = Object.assign(new Error('The user has exceeded the number of videos they may upload.'), {
      response: {
        status: 400,
        data: { error: { code: 400, errors: [{ reason: 'uploadLimitExceeded', domain: 'youtube.video' }] } },
      },
    });
    assert.equal(isYoutubeUploadLimitError(err), true);
  });

  it('matches the message when no response body is attached', () => {
    assert.equal(
      isYoutubeUploadLimitError(new Error('The user has exceeded the number of videos they may upload.')),
      true
    );
  });

  it('does not match other YouTube or network errors', () => {
    const quota = Object.assign(new Error('quota'), {
      response: { data: { error: { errors: [{ reason: 'quotaExceeded' }] } } },
    });
    assert.equal(isYoutubeUploadLimitError(quota), false);
    assert.equal(isYoutubeUploadLimitError(new Error('socket hang up')), false);
    assert.equal(isYoutubeUploadLimitError(null), false);
  });
});
