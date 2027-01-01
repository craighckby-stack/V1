import { resolveTargetToken } from '../src/lib/pipeline/target/target-store';
import { execSync } from 'node:child_process';
async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log('NO_TOKEN'); process.exit(1); }
  const H = `-H "Authorization: Bearer ${token}"`;
  const br = JSON.parse(execSync(`curl -s ${H} 'https://api.github.com/repos/craighckby-stack/V1/branches/loop-mirror'`, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  console.log(`loop-mirror: ${br.commit?.sha?.slice(0, 9)} | ${br.commit?.commit?.committer?.date} | ${br.commit?.commit?.message?.slice(0, 70)}`);
  const cmp = JSON.parse(execSync(`curl -s ${H} 'https://api.github.com/repos/craighckby-stack/V1/compare/main...loop-mirror'`, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  console.log(`ahead=${cmp.ahead_by} behind=${cmp.behind_by} files:`);
  for (const f of cmp.files ?? []) console.log(`  ${f.status}: ${f.filename} (+${f.additions}/-${f.deletions})`);
}
main();
