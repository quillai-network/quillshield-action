// @ts-check
// Reads the pull request's changed files from GitHub, so pull requests without Solidity are skipped.

/** GitHub lists at most 3,000 files for a pull request (30 pages of 100). */
export const MAX_LISTED_FILES = 3000;

/**
 * Every path the pull request touches, old and new names included for renames.
 * @param {{ apiUrl?: string, token: string, repository: string, pullNumber: number,
 *   fetchImpl?: typeof fetch, userAgent?: string }} options
 * @returns {Promise<string[]>}
 */
export async function listChangedFiles({
  apiUrl = "https://api.github.com",
  token,
  repository,
  pullNumber,
  fetchImpl = globalThis.fetch,
  userAgent = "quillshield-action",
}) {
  const paths = [];
  const pages = MAX_LISTED_FILES / 100;
  for (let page = 1; page <= pages; page += 1) {
    const url = `${apiUrl.replace(/\/+$/, "")}/repos/${repository}/pulls/${pullNumber}/files?per_page=100&page=${page}`;
    const response = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": userAgent,
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub answered HTTP ${response.status} when listing the pull request's files`);
    }
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new Error("GitHub returned an unexpected list of changed files");
    for (const file of batch) {
      if (typeof file?.filename === "string") paths.push(file.filename);
      if (typeof file?.previous_filename === "string") paths.push(file.previous_filename);
    }
    if (batch.length < 100) break;
  }
  return paths;
}
