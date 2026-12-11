export const SYNCED_FROM_MONOREPO_TRAILER: string;
export const MIRRORED_FROM_PUBLIC_TRAILER: string;
export const SKIP_MIRROR_BACK_TAG: string;
export const DEFAULT_WORKSPACE_PACKAGES: readonly string[];

export function shouldForwardSyncCommit(commitMessage: string): boolean;
export function formatForwardSyncCommitMessage(monorepoSha: string, subject?: string): string;
export function verifyStagedTreeHygiene(stagedDir: string): {
  ok: boolean;
  findings: string[];
  fileCount: number;
};
export function stageFromMonorepo(options: {
  sourceRepo: string;
  subdir?: string;
  outDir: string;
  ref?: string;
  fromWorktree?: boolean;
  verifyHygiene?: boolean;
}): {
  stagedDir: string;
  hygiene: {ok: boolean; findings: string[]; fileCount: number};
};
export function stageWorkspaceFromMonorepo(options: {
  sourceRepo: string;
  packages?: readonly string[];
  primaryPackage?: string;
  outDir: string;
  ref?: string;
  fromWorktree?: boolean;
  verifyHygiene?: boolean;
}): {
  stagedDir: string;
  hygiene: {ok: boolean; findings: string[]; fileCount: number};
  packages: string[];
};
