export const VERSION_FILE: string;
export function normalizeCommit(value: string | undefined | null): string | null;
export function versionJson(commit: string | undefined | null): string;
export function writeVersionFile(dir: string, commit: string | undefined | null): string;
