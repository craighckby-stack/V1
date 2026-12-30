import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log('NO_TOKEN'); process.exit(1); }
  const checks = JSON.parse(execSync(
    `curl -s -H "Authorization: Bearer ${token}" 'https://api.github.com/repos/craighckby-stack/V1/commits/15ec7e8b7/check-runs?per_page=20'`,
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  ));
  for (const c of checks.check_runs ?? []) {
    console.log(`${c.name} | ${c.status}/${c.conclusion} | ${c.started_at}`);
  }
}
main();
