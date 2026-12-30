/* Check whether the Cloudflare Workers Builds check still fires on new commits. */
import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log('NO_TOKEN'); process.exit(1); }
  const H = `-H "Authorization: Bearer ${token}"`;
  for (const ref of ['bcef5d67d', 'a8a46577df4c3015c44c4e26f0b1a39b5c9df144']) {
    try {
      const checks = JSON.parse(execSync(
        `curl -s ${H} 'https://api.github.com/repos/craighckby-stack/V1/commits/${ref}/check-runs?per_page=20'`,
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      ));
      const list = (checks.check_runs ?? []).map((c: { name: string; status: string; conclusion: string | null }) => `${c.name}=${c.status}/${c.conclusion ?? '-'}`);
      console.log(`${ref.slice(0, 9)}: ${list.length === 0 ? 'NO CHECK RUNS' : list.join(' | ')}`);
    } catch (e) {
      console.log(`${ref.slice(0, 9)}: check failed: ${(e as Error).message.slice(0, 80)}`);
    }
  }
}
main();
