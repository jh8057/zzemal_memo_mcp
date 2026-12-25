import { downloadBackup } from '../backup-client.js';
import { fail } from '../fail.js';

async function main() {
  const [directory, ...rest] = process.argv.slice(2);
  if (!directory || rest.length > 0) throw new Error('usage: backup <directory>');
  const { MEMO_SERVER_URL: serverUrl, MEMO_API_KEY: apiKey } = process.env;
  if (!serverUrl) throw new Error('MEMO_SERVER_URL is not set');
  if (!apiKey) throw new Error('MEMO_API_KEY is not set');

  const { file, memos, prompts, cards } = await downloadBackup({ serverUrl, apiKey, directory });
  console.log(
    `${new Date().toISOString()} saved ${memos} memos, ${prompts} prompts and ${cards} cards to ${file}`,
  );
}

main().catch(fail);
