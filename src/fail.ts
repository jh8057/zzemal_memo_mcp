/** Ends the process. Prints the message only: an "Invalid URL" error object includes the URL and its password. */
export function fail(error: unknown): never {
  console.error(error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
}
