import assert from 'node:assert/strict';
import test from 'node:test';
import { detectSecret } from '../../src/safety/secrets.mjs';
import {
  sampleAiKeyB,
  sampleCloudAccessKey,
  sampleFineGrainedRepoToken,
  sampleRepoToken,
  sampleCloudApiKey,
  sampleJwt,
  sampleRegistryToken,
  sampleAiKeyA,
  sampleRouterKey,
  sampleAiProjectKey,
  samplePasswordAssignment,
  samplePem,
  sampleChatToken,
  sampleChatAppToken,
  sampleServiceRoleKeys,
} from './secret-samples.mjs';

test('secret detector catches constructed credentials and ignores ordinary text', () => {
  assert.equal(detectSecret(samplePasswordAssignment()), true);
  assert.equal(detectSecret('api_key: abcdefghijklmnop'), true);
  assert.equal(detectSecret('Bearer abcdefghijklmnopqr'), true);
  assert.equal(detectSecret(sampleAiKeyA()), true);
  assert.equal(detectSecret(sampleAiProjectKey()), true);
  assert.equal(detectSecret(sampleAiKeyB()), true);
  assert.equal(detectSecret(sampleRouterKey()), true);
  assert.equal(detectSecret(sampleRepoToken()), true);
  assert.equal(detectSecret(sampleFineGrainedRepoToken()), true);
  assert.equal(detectSecret(sampleJwt()), true);
  assert.equal(detectSecret(sampleChatToken()), true);
  assert.equal(detectSecret(sampleChatAppToken()), true);
  assert.equal(detectSecret(sampleRegistryToken()), true);
  assert.equal(detectSecret(sampleCloudApiKey()), true);
  assert.equal(detectSecret(sampleCloudAccessKey()), true);
  for (const key of sampleServiceRoleKeys()) {
    assert.equal(detectSecret(key), true, key);
    assert.equal(detectSecret(key.toUpperCase()), true, key);
  }
  assert.equal(detectSecret(samplePem()), true);
  assert.equal(detectSecret('service-role credentials'), false);
  assert.equal(detectSecret('Remember the service_role naming convention.'), false);
  assert.equal(detectSecret('Always cite Lucy IDs'), false);
  assert.equal(detectSecret('what is 2+2'), false);
  assert.equal(detectSecret('Prefer gold accents'), false);
});
