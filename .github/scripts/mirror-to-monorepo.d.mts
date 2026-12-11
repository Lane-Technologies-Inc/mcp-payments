export const DEFAULT_MIRROR_EXCLUDES: readonly string[];

export function shouldMirrorPublicCommit(commitMessage: string): boolean;
export function stampPatchWithTrailer(patchText: string, publicRepoSlug: string, sha: string): string;
export function remapPatchPaths(patchText: string, pathRemaps: readonly (readonly [string, string])[]): string;
export function collectMirrorableCommits(
  publicRepoDir: string,
  rangeSpec: string,
): {
  included: Array<{sha: string; subject: string; author: string}>;
  skipped: Array<{sha: string; subject: string; reason: string}>;
};
export function mirrorCommitsToMonorepo(options: {
  publicRepoDir: string;
  monorepoDir: string;
  rangeSpec: string;
  subdir?: string;
  publicRepoSlug?: string;
  branchName?: string;
  includePaths?: readonly string[];
  pathRemaps?: readonly (readonly [string, string])[];
  excludes?: readonly string[];
  patchOutDir?: string;
}): {
  status: 'noop' | 'applied' | 'conflict';
  branch: string | null;
  applied: Array<{sha: string; subject: string; author: string; patchFile: string; monorepoSha: string}>;
  skipped: Array<{sha: string; subject: string; reason: string}>;
  conflictingCommit?: {sha: string; subject: string; author: string; patchFile: string};
  error?: string;
  patchFiles: string[];
};
