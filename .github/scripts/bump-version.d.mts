export function applyVersionBump(pkgRoot: string, nextVersion: string, changelogSection: string): void;
export function applyProtoVersionBump(protoRoot: string, nextVersion: string, sdkRoot?: string | null): void;
export function prependChangelog(existing: string, version: string, section: string): string;
