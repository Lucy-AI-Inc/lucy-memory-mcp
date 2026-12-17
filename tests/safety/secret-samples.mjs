export function sampleCloudAccessKey() {
  return ['AKI', 'A'].join('') + 'A'.repeat(16);
}

export function sampleRepoToken() {
  return ['ghp', '_'].join('') + 'a'.repeat(36);
}

export function sampleFineGrainedRepoToken() {
  return ['github', '_pat_', 'a'.repeat(32)].join('');
}

export function sampleJwt() {
  return `eyJ${'a'.repeat(20)}.${'b'.repeat(10)}.${'c'.repeat(10)}`;
}

export function samplePem() {
  return ['-----BEGIN', ' PRIVATE KEY-----'].join('');
}

export function samplePaymentLiveKey() {
  return ['sk', '_live_'].join('') + 'a'.repeat(16);
}

export function sampleServiceRoleKeys() {
  const separators = ['_', '-', ''];
  return separators.flatMap((first) => separators.map((second) => `example${first}service${second}role`));
}

export function sampleAiKeyA() {
  return ['sk', '-', 'a'.repeat(20)].join('');
}

export function sampleAiProjectKey() {
  return ['sk', '-proj-', 'a'.repeat(24)].join('');
}

export function sampleAiKeyB() {
  return ['sk', '-ant-api03-', 'a'.repeat(32)].join('');
}

export function sampleRouterKey() {
  return ['sk', '-or-v1-', 'a'.repeat(32)].join('');
}

export function sampleChatToken() {
  return ['xox', 'b-', '1'.repeat(12), '-', 'a'.repeat(24)].join('');
}

export function sampleChatAppToken() {
  return ['xapp', '-1-', 'a'.repeat(32)].join('');
}

export function sampleRegistryToken() {
  return ['npm', '_', 'a'.repeat(32)].join('');
}

export function sampleCloudApiKey() {
  return ['AI', 'za', 'a'.repeat(35)].join('');
}

export function samplePasswordAssignment() {
  return ['password', '=', 'supersecretvalue'].join('');
}
