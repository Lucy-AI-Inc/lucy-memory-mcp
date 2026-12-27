import {
  AgentMemoryClient,
  createHostedAgentMemoryClient,
  createLucyHttpTransport,
  toRecentRequestDto,
  validateRecentResponse,
  type AgentMemoryTransport,
  type CanonicalRecallResponse,
  type CanonicalRecallResult,
  type ForgetRevokeProposalRequest,
  type ProposalConflict,
  type ProposalConflictCandidate,
  type ProposalConflictReason,
  type RecallMatchMode,
  type RecallNotice,
  type RecallNoticeObject,
  type RecallQueryExpansion,
  type RecallRequest,
  type RecallResponse,
  type RecentItem,
  type RecentRequest,
  type RecentResponse,
  type TransportRequest,
} from '@trylucy/agent-memory';
import type { Server } from '@modelcontextprotocol/server';
import {
  createLucyMemoryMcpServer, LUCY_MEMORY_PROMPT_NAMES, LUCY_MEMORY_PROMPTS, LUCY_MEMORY_TOOL_NAMES,
  type LucyMemoryMcpServerOptions, type LucyMemoryPromptName, type LucyMemoryToolName,
} from '@trylucy/agent-memory/mcp';
import { startLucyMemoryMcpStdio, type LucyMemoryStdioRuntime } from '@trylucy/agent-memory/mcp/stdio';
import {
  createOAuthResourceServer,
  createProtectedResourceMetadata,
  type HostedMcpOperation,
  type ProtectedResourceMetadata,
} from '@trylucy/agent-memory/mcp/resource-server';
import {
  installHermesLucyConfig,
  lucyMcpConfig,
  resetHermesLucyArtifacts,
  resetHermesLucyBackup,
  uninstallHermesLucyConfig,
  type HermesLucyInstallOptions,
} from '@trylucy/agent-memory/hermes';

const transport: AgentMemoryTransport = createLucyHttpTransport({ baseUrl: 'https://www.trylucy.ai' });
const client = new AgentMemoryClient({ transport, token: 'compile-only-token', permissions: ['memory:read', 'memory:propose'] });
const hostedClient = createHostedAgentMemoryClient({
  authContext: {
    subject: 'user_123',
    workspaceId: 'workspace_123',
    scopes: ['openid', 'memory:read', 'memory:propose'],
  },
  exchangeUrl: 'https://exchange.example.test/v1/agent-memory',
  serviceToken: 'server-service-token',
  transport,
});
const recall: RecallRequest = { query: 'name', scope: { kind: 'user' } };
const scored: RecallRequest = { ...recall, limit: 20, include_scores: true, include_identity: true };
const page: RecallRequest = { ...scored, cursor: 'page-2_A', include_query_expansion: true };
// @ts-expect-error cursor must be a string
const invalidCursor: RecallRequest = { ...recall, cursor: 2 };
// @ts-expect-error include_query_expansion must be boolean
const invalidExpansion: RecallRequest = { ...recall, include_query_expansion: 'true' };
// @ts-expect-error match modes are limited to the published values
const invalidMode: RecallMatchMode = 'other';
// @ts-expect-error include_scores must be boolean
const invalid: RecallRequest = { ...recall, include_scores: 'true' };
// @ts-expect-error include_identity must be boolean
const invalidIdentity: RecallRequest = { ...recall, include_identity: 'true' };
const canonical: Promise<CanonicalRecallResponse> = client.recallCanonical(JSON.stringify(page));
const v1: Promise<RecallResponse> = client.recall(JSON.stringify(page));
const structured: RecallNoticeObject = (await canonical).notices[0];
const notice: RecallNotice = (await v1).notices[0];
const mixed: RecallResponse['notices'] = [structured, 'legacy'];
// @ts-expect-error canonical notices cannot be strings
const textNotices: CanonicalRecallResponse['notices'] = ['legacy'];
for (const response of [await canonical, await v1]) {
  const cursor: string | undefined = response.next_cursor;
  const expansion: RecallQueryExpansion | undefined = response.query_expansion;
  if (expansion) {
    const original: string = expansion.original_query;
    const terms: string[] = expansion.normalized_terms;
    const mode: RecallMatchMode = expansion.match_mode;
  }
  // @ts-expect-error the last page may omit next_cursor
  const requiredCursor: string = response.next_cursor;
  // @ts-expect-error query expansion is opt-in
  const requiredExpansion: RecallQueryExpansion = response.query_expansion;
  const memoryId: `mem_${string}` | undefined = response.results[0].memory_id;
  const score: number | undefined = response.results[0].score;
  // @ts-expect-error scores may be absent
  const required: number = response.results[0].score;
}
// @ts-expect-error canonical results may omit memory_id
const canonicalId: string = (await canonical).results[0].memory_id;
interface ExtendedCanonicalRecallResult extends CanonicalRecallResult { localTag?: string }
// @ts-expect-error v1 results may omit memory_id
const v1Id: string = (await v1).results[0].memory_id;

const recentTool: LucyMemoryToolName = 'memory_list_recent';
const hostedRecent: HostedMcpOperation = recentTool;
const recentOperation: TransportRequest['operation'] = 'recent';
const recentRequest: RecentRequest = { scope: { kind: 'workspace' }, types: ['memory', 'file'], limit: 10 };
const recent: Promise<RecentResponse> = client.listRecent(JSON.stringify(recentRequest));
const defaults: Promise<RecentResponse> = client.listRecent();
const item: RecentItem = validateRecentResponse(await recent, toRecentRequestDto(recentRequest)).items[0];
if (item.type === 'file') {
  const contentType: string = item.content_type;
  // @ts-expect-error only memory items have a kind
  item.kind;
} else {
  const kind: string = item.kind;
  // @ts-expect-error only files have a content type
  item.content_type;
}
// @ts-expect-error unsupported item type
const invalidTypes: RecentRequest = { types: ['proposal'] };
// @ts-expect-error recent listings do not accept paging
const pagedRecent: RecentRequest = { cursor: 'next' };
// @ts-expect-error the low-level client accepts only JSON text
client.listRecent(recentRequest);

const targetless = { operation: 'forget', key: 'profile.name', scope: recall.scope, justification: 'Outdated', idempotency_key: '123e4567-e89b-42d3-a456-426614174000' } as const;
const forget: ForgetRevokeProposalRequest = { ...targetless, record_id: 'rec_1' };
const revoke: ForgetRevokeProposalRequest = { ...targetless, operation: 'revoke', memory_id: 'mem_1' };
for (const proposal of [await client.propose(JSON.stringify(forget)), await client.proposalStatus('{"proposal_id":"proposal_456"}')]) {
  const flag: true | undefined = proposal.has_conflict;
  const summary: string | undefined = proposal.conflict_summary;
  const conflict: ProposalConflict | undefined = proposal.conflict;
  if (conflict) {
    const resolution: 'human_in_lucy' = conflict.resolution_required;
    const candidate: ProposalConflictCandidate = conflict.candidates[0];
    const reason: ProposalConflictReason = candidate.reason;
    // @ts-expect-error candidate identity may be unavailable
    const id: string = candidate.memory_id;
  }
}
// @ts-expect-error unknown conflict reason
const unknownReason: ProposalConflictReason = 'other';
// @ts-expect-error targets are mutually exclusive
const both: ForgetRevokeProposalRequest = { ...forget, memory_id: 'mem_1' };
// @ts-expect-error a target is required
const neither: ForgetRevokeProposalRequest = targetless;
// @ts-expect-error forget cannot supply content
const withContent: ForgetRevokeProposalRequest = { ...forget, content: 'Ada' };
// @ts-expect-error revoke cannot supply kind
const withKind: ForgetRevokeProposalRequest = { ...revoke, kind: 'fact' };
// @ts-expect-error forget cannot supply expected_version
const withVersion: ForgetRevokeProposalRequest = { ...forget, expected_version: 1 };

const options: LucyMemoryMcpServerOptions = { client };
const server: Promise<Server> = createLucyMemoryMcpServer(options);
const tool: LucyMemoryToolName = LUCY_MEMORY_TOOL_NAMES[0];
const prompt: LucyMemoryPromptName = LUCY_MEMORY_PROMPT_NAMES[0];
const promptName: 'reconcile' = LUCY_MEMORY_PROMPTS[0].name;
const argument: 'scope_kind' | 'project_id' = LUCY_MEMORY_PROMPTS[0].arguments[0].name;
// @ts-expect-error a workflow prompt is not a tool
const promptTool: LucyMemoryToolName = prompt;
const runtime: Promise<LucyMemoryStdioRuntime> = startLucyMemoryMcpStdio({ client });
const metadata: ProtectedResourceMetadata = createProtectedResourceMetadata({
  resource: 'https://mcp.example.test/mcp',
  authorizationServers: ['https://auth.example.test/'],
});
const resourceServer = createOAuthResourceServer({
  resource: metadata.resource,
  issuer: metadata.authorization_servers[0],
  jwksUri: 'https://auth.example.test/jwks',
  introspectionEndpoint: 'https://auth.example.test/introspect',
  introspectionAuthorization: 'Basic resource-server-credential',
});
void resourceServer.authenticate({
  authorization: 'Bearer caller-token',
});
const legacyResourceServer = createOAuthResourceServer({
  resource: metadata.resource,
  issuer: metadata.authorization_servers[0],
  introspectionEndpoint: 'https://auth.example.test/introspect',
  resolveMembership: async ({ subject }) => ({
    userId: subject,
    workspaceId: 'workspace_legacy',
  }),
  createHostedClient: async () => client,
  staticBearer: {
    token: 'legacy-staging-token',
    resources: ['https://legacy-staging.example.test/mcp'],
  },
});
void legacyResourceServer.authorize({
  authorization: 'Bearer caller-token',
  operation: 'memory_recall',
});
const hermesOptions: HermesLucyInstallOptions = {
  profilePath: '/tmp/lucy-profile',
  artifact: { sourcePath: '/tmp/lucy-memory-mcp.mjs', nodePath: '/usr/bin/node', version: '1.0.0', expectedSourceGitSha: '0123456789abcdef0123456789abcdef01234567' },
  baseUrl: 'https://www.trylucy.ai',
  tokenEnv: 'LUCY_MEMORY_TOKEN',
};
const installation = installHermesLucyConfig('/tmp/lucy-profile/config.yaml', hermesOptions);
void installation.path;
void installation.backup;
const receipt = installation.artifact;
void receipt.format;
void receipt.version;
void receipt.path;
void receipt.entrypoint;
void receipt.node_path;
void receipt.artifact_digest;
void receipt.source_git_sha;
void receipt.package_name;
void receipt.package_version;
void receipt.source_repository;
void receipt.source_git_closure_digest;
void receipt.dependency_provenance.type;
void receipt.dependency_provenance.lockfile;
void receipt.dependency_provenance.lockfile_sha256;
void receipt.dependency_provenance.closure_digest;
void receipt.dependency_provenance.npm_cli_version;
void receipt.compatibility.node.required_range;
void receipt.compatibility.node.verified_version;
void receipt.compatibility.hermes?.required_range;
void receipt.compatibility.hermes?.verified_host_version;
void receipt.created_at;
void receipt.receiptPath;
const generatedMcpConfig = lucyMcpConfig({ ...hermesOptions, artifact: receipt });
void generatedMcpConfig.command;
void generatedMcpConfig.args;
void generatedMcpConfig.env;
void generatedMcpConfig.x_lucy_memory_artifact.version;
void generatedMcpConfig.x_lucy_memory_artifact.artifact_digest;
void generatedMcpConfig.x_lucy_memory_artifact.source_git_sha;
void generatedMcpConfig.x_lucy_memory_artifact.package_name;
void generatedMcpConfig.x_lucy_memory_artifact.package_version;
void generatedMcpConfig.x_lucy_memory_artifact.source_repository;
void generatedMcpConfig.x_lucy_memory_artifact.compatibility.node.required_range;
void generatedMcpConfig.x_lucy_memory_artifact.receipt_path;
void uninstallHermesLucyConfig('/tmp/lucy-profile/config.yaml', { profilePath: hermesOptions.profilePath });
void resetHermesLucyBackup('/tmp/lucy-profile/config.yaml', { profilePath: hermesOptions.profilePath });
void resetHermesLucyArtifacts('/tmp/lucy-profile/config.yaml', { profilePath: hermesOptions.profilePath });
void server; void tool; void runtime; void metadata; void hostedClient;
